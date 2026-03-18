//+------------------------------------------------------------------+
//|                                            BEX_MT5_History_Sync.mq5 |
//|      Pushes closed MT5 trades to a Cloudflare Worker safely      |
//+------------------------------------------------------------------+
#property strict

input string InpHistoryBaseUrl      = "https://bex-mt5-history-ingest.peymanp370.workers.dev";
input string InpHistoryPath         = "/ingest";
input string InpIngestToken         = "bex_mt5_sync_2026_9fA7xK2qP8mN4vT1zR6w";
input int    InpSyncSeconds         = 30;
input int    InpLookbackDays        = 20;
input bool   InpOnlyMagicMatch      = false;
input long   InpMagicNumber         = 370999;
input bool   InpOnlyBexSymbols      = true;
input bool   InpVerbose             = true;

string   g_stateKeyTime = "BEX_MT5_HISTORY_LAST_SYNC_CLOSE_TIME";
string   g_stateKeyDeal = "BEX_MT5_HISTORY_LAST_SYNC_DEAL_TICKET";
datetime g_lastRun = 0;

string TrimBoth(string s)
{
   while(StringLen(s) > 0)
   {
      ushort c = StringGetCharacter(s, 0);
      if(c == ' ' || c == '\n' || c == '\r' || c == '\t') s = StringSubstr(s, 1);
      else break;
   }
   while(StringLen(s) > 0)
   {
      int last = StringLen(s) - 1;
      ushort c2 = StringGetCharacter(s, last);
      if(c2 == ' ' || c2 == '\n' || c2 == '\r' || c2 == '\t') s = StringSubstr(s, 0, last);
      else break;
   }
   return s;
}

string UrlEncode(string s)
{
   string out = "";
   for(int i = 0; i < StringLen(s); i++)
   {
      ushort c = StringGetCharacter(s, i);
      bool safe =
         (c >= 'a' && c <= 'z') ||
         (c >= 'A' && c <= 'Z') ||
         (c >= '0' && c <= '9') ||
         c == '-' || c == '_' || c == '.' || c == '~';

      if(safe) out += ShortToString(c);
      else if(c == ' ') out += "%20";
      else out += StringFormat("%%%02X", (int)c);
   }
   return out;
}

bool IsBexSymbol(string symbol)
{
   string s = symbol;
   StringToUpper(s);
   return (StringFind(s, "XAUUSD") >= 0 || StringFind(s, "XAGUSD") >= 0);
}

string EscapeJson(string s)
{
   string out = "";
   for(int i = 0; i < StringLen(s); i++)
   {
      ushort c = StringGetCharacter(s, i);
      if(c == '"') out += "\\\"";
      else if(c == '\\') out += "\\\\";
      else if(c == '\n') out += "\\n";
      else if(c == '\r') out += "\\r";
      else if(c == '\t') out += "\\t";
      else out += ShortToString(c);
   }
   return out;
}

long GetLastSyncedCloseTimeSec()
{
   if(GlobalVariableCheck(g_stateKeyTime))
      return (long)GlobalVariableGet(g_stateKeyTime);

   return (long)(TimeCurrent() - (InpLookbackDays * 24 * 60 * 60));
}

ulong GetLastSyncedDealTicket()
{
   if(GlobalVariableCheck(g_stateKeyDeal))
      return (ulong)GlobalVariableGet(g_stateKeyDeal);

   return 0;
}

void SetLastSyncedCursor(long ts, ulong dealTicket)
{
   GlobalVariableSet(g_stateKeyTime, (double)ts);
   GlobalVariableSet(g_stateKeyDeal, (double)dealTicket);
}

bool IsAfterCursor(datetime closeTime, ulong dealTicket, long lastCloseSec, ulong lastDealTicket)
{
   long closeSec = (long)closeTime;
   if(closeSec > lastCloseSec) return true;
   if(closeSec < lastCloseSec) return false;
   return (dealTicket > lastDealTicket);
}

void SortDealsByCursor(ulong &tickets[], datetime &closeTimes[])
{
   int n = ArraySize(tickets);
   for(int i = 1; i < n; i++)
   {
      ulong keyTicket = tickets[i];
      datetime keyClose = closeTimes[i];
      int j = i - 1;

      while(j >= 0)
      {
         bool shouldShift = false;
         if((long)closeTimes[j] > (long)keyClose) shouldShift = true;
         else if((long)closeTimes[j] == (long)keyClose && tickets[j] > keyTicket) shouldShift = true;

         if(!shouldShift) break;

         tickets[j + 1] = tickets[j];
         closeTimes[j + 1] = closeTimes[j];
         j--;
      }

      tickets[j + 1] = keyTicket;
      closeTimes[j + 1] = keyClose;
   }
}

bool CollectPositionContext(long positionId, double &entryPrice, datetime &openTime, string &entrySideReal)
{
   entryPrice = 0.0;
   openTime = 0;
   entrySideReal = "";

   int total = HistoryDealsTotal();
   for(int i = 0; i < total; i++)
   {
      ulong dealTicket = HistoryDealGetTicket(i);
      if(dealTicket == 0) continue;
      long posId = (long)HistoryDealGetInteger(dealTicket, DEAL_POSITION_ID);
      if(posId != positionId) continue;

      long entry = HistoryDealGetInteger(dealTicket, DEAL_ENTRY);
      if(entry == DEAL_ENTRY_IN || entry == DEAL_ENTRY_INOUT)
      {
         datetime dt = (datetime)HistoryDealGetInteger(dealTicket, DEAL_TIME);
         if(openTime == 0 || dt < openTime)
         {
            openTime = dt;
            entryPrice = HistoryDealGetDouble(dealTicket, DEAL_PRICE);

            long entryDealType = HistoryDealGetInteger(dealTicket, DEAL_TYPE);
            if(entryDealType == DEAL_TYPE_BUY) entrySideReal = "BUY";
            else if(entryDealType == DEAL_TYPE_SELL) entrySideReal = "SELL";
            else entrySideReal = "";
         }
      }
   }

   return (openTime > 0);
}

bool SendJson(string url, string jsonBody, string &response, int &httpCode)
{
   char postData[];
   char result[];
   string headers = "Content-Type: application/json\r\n";
   int timeout = 10000;

   StringToCharArray(jsonBody, postData, 0, WHOLE_ARRAY, CP_UTF8);
   ArrayResize(postData, ArraySize(postData) - 1);

   ResetLastError();
   httpCode = WebRequest("POST", url, headers, timeout, postData, result, headers);
   if(httpCode == -1)
   {
      Print("BEX HISTORY: WebRequest failed err=", GetLastError(), " url=", url);
      return false;
   }

   response = CharArrayToString(result);
   return true;
}

void SyncHistory()
{
   datetime now = TimeCurrent();
   long lastCloseSec = GetLastSyncedCloseTimeSec();
   ulong lastDealTicket = GetLastSyncedDealTicket();
   datetime fromTs = (datetime)MathMax((long)(now - (InpLookbackDays * 24 * 60 * 60)), lastCloseSec - 300);

   if(!HistorySelect(fromTs, now))
   {
      Print("BEX HISTORY: HistorySelect failed from=", TimeToString(fromTs), " to=", TimeToString(now));
      return;
   }

   int total = HistoryDealsTotal();
   int sent = 0;
   int skipped = 0;
   int failed = 0;
   long cursorCloseSec = lastCloseSec;
   ulong cursorDealTicket = lastDealTicket;

   ulong candidateTickets[];
   datetime candidateCloseTimes[];
   ArrayResize(candidateTickets, 0);
   ArrayResize(candidateCloseTimes, 0);

   for(int i = 0; i < total; i++)
   {
      ulong dealTicket = HistoryDealGetTicket(i);
      if(dealTicket == 0) continue;

      long entry = HistoryDealGetInteger(dealTicket, DEAL_ENTRY);
      if(entry != DEAL_ENTRY_OUT && entry != DEAL_ENTRY_OUT_BY && entry != DEAL_ENTRY_INOUT)
      {
         skipped++;
         continue;
      }

      datetime closeTime = (datetime)HistoryDealGetInteger(dealTicket, DEAL_TIME);
      if(!IsAfterCursor(closeTime, dealTicket, lastCloseSec, lastDealTicket))
      {
         skipped++;
         continue;
      }

      string symbol = HistoryDealGetString(dealTicket, DEAL_SYMBOL);
      if(InpOnlyBexSymbols && !IsBexSymbol(symbol))
      {
         skipped++;
         continue;
      }

      long magic = (long)HistoryDealGetInteger(dealTicket, DEAL_MAGIC);
      if(InpOnlyMagicMatch && magic != InpMagicNumber)
      {
         skipped++;
         continue;
      }

      long dealType = HistoryDealGetInteger(dealTicket, DEAL_TYPE);
      if(dealType != DEAL_TYPE_BUY && dealType != DEAL_TYPE_SELL)
      {
         skipped++;
         continue;
      }

      int next = ArraySize(candidateTickets);
      ArrayResize(candidateTickets, next + 1);
      ArrayResize(candidateCloseTimes, next + 1);
      candidateTickets[next] = dealTicket;
      candidateCloseTimes[next] = closeTime;
   }

   SortDealsByCursor(candidateTickets, candidateCloseTimes);

   string url = InpHistoryBaseUrl + InpHistoryPath;
   if(StringLen(TrimBoth(InpIngestToken)) > 0)
      url += "?token=" + UrlEncode(TrimBoth(InpIngestToken));

   for(int k = 0; k < ArraySize(candidateTickets); k++)
   {
      ulong dealTicket = candidateTickets[k];
      datetime closeTime = candidateCloseTimes[k];
      string symbol = HistoryDealGetString(dealTicket, DEAL_SYMBOL);

      long dealType = HistoryDealGetInteger(dealTicket, DEAL_TYPE);
      string closingDealSide = (dealType == DEAL_TYPE_BUY) ? "BUY" : "SELL";

      long magic = (long)HistoryDealGetInteger(dealTicket, DEAL_MAGIC);
      long positionId = (long)HistoryDealGetInteger(dealTicket, DEAL_POSITION_ID);
      double entryPrice = 0.0;
      datetime openTime = 0;
      string entrySideReal = "";
      CollectPositionContext(positionId, entryPrice, openTime, entrySideReal);

      if(StringLen(entrySideReal) == 0)
      {
         if(closingDealSide == "BUY") entrySideReal = "SELL";
         else if(closingDealSide == "SELL") entrySideReal = "BUY";
      }

      double closePrice = HistoryDealGetDouble(dealTicket, DEAL_PRICE);
      double volume = HistoryDealGetDouble(dealTicket, DEAL_VOLUME);
      double profit = HistoryDealGetDouble(dealTicket, DEAL_PROFIT);
      double commission = HistoryDealGetDouble(dealTicket, DEAL_COMMISSION);
      double swap = HistoryDealGetDouble(dealTicket, DEAL_SWAP);
      double fee = HistoryDealGetDouble(dealTicket, DEAL_FEE);
      string comment = HistoryDealGetString(dealTicket, DEAL_COMMENT);
      ulong orderId = (ulong)HistoryDealGetInteger(dealTicket, DEAL_ORDER);

      string body = "{";
      body += "\"deal_id\":\"" + (string)dealTicket + "\",";
      body += "\"order_id\":\"" + (string)orderId + "\",";
      body += "\"position_id\":\"" + (string)positionId + "\",";
      body += "\"account_login\":\"" + (string)AccountInfoInteger(ACCOUNT_LOGIN) + "\",";
      body += "\"symbol\":\"" + EscapeJson(symbol) + "\",";
      body += "\"entry_side_real\":\"" + entrySideReal + "\",";
      body += "\"closing_deal_side\":\"" + closingDealSide + "\",";
      body += "\"side\":\"" + closingDealSide + "\",";
      body += "\"entry_kind\":\"CLOSED\",";
      body += "\"volume\":" + DoubleToString(volume, 2) + ",";
      body += "\"entry_price\":" + DoubleToString(entryPrice, (int)SymbolInfoInteger(symbol, SYMBOL_DIGITS)) + ",";
      body += "\"exit_price\":" + DoubleToString(closePrice, (int)SymbolInfoInteger(symbol, SYMBOL_DIGITS)) + ",";
      body += "\"profit\":" + DoubleToString(profit, 2) + ",";
      body += "\"commission\":" + DoubleToString(commission, 2) + ",";
      body += "\"swap\":" + DoubleToString(swap, 2) + ",";
      body += "\"fee\":" + DoubleToString(fee, 2) + ",";
      body += "\"magic\":" + (string)magic + ",";
      body += "\"comment\":\"" + EscapeJson(comment) + "\",";
      body += "\"open_time\":" + (string)((long)openTime) + ",";
      body += "\"close_time\":" + (string)((long)closeTime) + ",";
      body += "\"status\":\"CLOSED\",";
      body += "\"source\":\"BEX_MT5_History_Sync\"";
      body += "}";

      string response = "";
      int httpCode = 0;
      bool ok = SendJson(url, body, response, httpCode);
      if(!ok || httpCode < 200 || httpCode >= 300)
      {
         failed++;
         Print("BEX HISTORY: ingest failed. code=", httpCode, " deal=", dealTicket, " response=", response);
         break;
      }

      sent++;
      cursorCloseSec = (long)closeTime;
      cursorDealTicket = dealTicket;

      if(InpVerbose)
         Print("BEX HISTORY: synced deal=", dealTicket, " symbol=", symbol, " pnl=", DoubleToString(profit + commission + swap + fee, 2));
   }

   if(cursorCloseSec > lastCloseSec || (cursorCloseSec == lastCloseSec && cursorDealTicket > lastDealTicket))
      SetLastSyncedCursor(cursorCloseSec, cursorDealTicket);

   Print("BEX HISTORY: sync done. sent=", sent, " skipped=", skipped, " failed=", failed, " last_close=", (string)cursorCloseSec, " last_deal=", (string)cursorDealTicket);
}

int OnInit()
{
   Print("BEX HISTORY: init. worker=", InpHistoryBaseUrl);
   EventSetTimer(1);
   return(INIT_SUCCEEDED);
}

void OnDeinit(const int reason)
{
   EventKillTimer();
}

void OnTimer()
{
   datetime now = TimeLocal();
   if((now - g_lastRun) < InpSyncSeconds)
      return;

   g_lastRun = now;
   SyncHistory();
}

void OnTick()
{
}
