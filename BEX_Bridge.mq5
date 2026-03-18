//+------------------------------------------------------------------+
//|                                             BEX_Bridge_chart_symbol_fixed_v3.mq5 |
//|                Safer MT5 bridge for BEX execution-gate           |
//+------------------------------------------------------------------+
#property strict

#include <Trade/Trade.mqh>
CTrade trade;

// -------------------- Inputs --------------------
input string InpBridgeBaseUrl           = "https://bex-position-engine.peymanp370.workers.dev";
input bool   InpUseChartSymbol          = true;
input string InpSymbolToQuery           = ""; // leave empty to use chart symbol
input int    InpPollSeconds             = 2;
input bool   InpAllowAutoTrade          = true;
input bool   InpOnePositionOnly         = true;
input bool   InpSkipIfPendingExists     = true;
input long   InpMagicNumber             = 370999;
input int    InpSlippagePoints          = 50;
input bool   InpUseBrokerSymbolMap      = true;
input bool   InpSendMarketPrice         = true;
input bool   InpUseMidPrice             = true;
input int    InpMaxAgeSeconds           = 180;
input int    InpLocalDuplicateCooldown  = 180;
input bool   InpEnableExecutionReport   = false;
input string InpExecutionReportPath     = "/report-execution";
input bool   InpVerboseJson             = true;
input bool   InpLogScoreBreakdown       = true;
input bool   InpOnlyLogStateChanges     = true;
input int    InpRepeatLogCooldownSec    = 15;

// Optional broker symbol mapping
input string InpBrokerXAU               = "XAUUSD";
input string InpBrokerXAG               = "XAGUSD";

// -------------------- State --------------------
datetime g_lastPoll = 0;
string   g_lastFingerprint = "";
datetime g_lastFingerprintAt = 0;
string   g_lastDecisionSummary = "";
datetime g_lastDecisionAt = 0;

// -------------------- Helpers --------------------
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

      if(safe)
      {
         out += ShortToString(c);
      }
      else if(c == ' ')
      {
         out += "%20";
      }
      else
      {
         out += StringFormat("%%%02X", (int)c);
      }
   }
   return out;
}

string GetBrokerSymbol(string bexSymbol)
{
   if(!InpUseBrokerSymbolMap)
      return bexSymbol;

   if(bexSymbol == "XAUUSD")
      return InpBrokerXAU;

   if(bexSymbol == "XAGUSD")
      return InpBrokerXAG;

   return bexSymbol;
}


string ResolveBexSymbolFromChart(string chartSymbol)
{
   string sym = chartSymbol;
   StringToUpper(sym);
   if(StringFind(sym, "XAUUSD") >= 0)
      return "XAUUSD";
   if(StringFind(sym, "XAGUSD") >= 0)
      return "XAGUSD";
   return sym;
}

string GetBexSymbolToQuery()
{
   string chartResolved = ResolveBexSymbolFromChart(_Symbol);

   if(InpUseChartSymbol)
      return chartResolved;

   string bex = TrimBoth(InpSymbolToQuery);
   StringToUpper(bex);
   if(StringLen(bex) == 0)
      return chartResolved;

   if(bex != "XAUUSD" && bex != "XAGUSD")
      return chartResolved;

   return bex;
}

bool HasOpenPositionForSymbol(string brokerSymbol)
{
   int total = PositionsTotal();
   for(int i = 0; i < total; i++)
   {
      ulong ticket = PositionGetTicket(i);
      if(ticket == 0)
         continue;

      if(!PositionSelectByTicket(ticket))
         continue;

      string sym = PositionGetString(POSITION_SYMBOL);
      long magic = PositionGetInteger(POSITION_MAGIC);
      if(sym == brokerSymbol && magic == InpMagicNumber)
         return true;
   }
   return false;
}

bool HasPendingOrderForSymbol(string brokerSymbol)
{
   int total = OrdersTotal();
   for(int i = 0; i < total; i++)
   {
      ulong ticket = OrderGetTicket(i);
      if(ticket == 0)
         continue;

      if(!OrderSelect(ticket))
         continue;

      string sym = OrderGetString(ORDER_SYMBOL);
      long magic = OrderGetInteger(ORDER_MAGIC);
      ENUM_ORDER_STATE state = (ENUM_ORDER_STATE)OrderGetInteger(ORDER_STATE);

      if(sym == brokerSymbol && magic == InpMagicNumber)
      {
         if(state == ORDER_STATE_PLACED || state == ORDER_STATE_PARTIAL)
            return true;
      }
   }
   return false;
}

string TrimLeftStr(string s)
{
   while(StringLen(s) > 0)
   {
      ushort c = StringGetCharacter(s, 0);
      if(c == ' ' || c == '\n' || c == '\r' || c == '\t')
         s = StringSubstr(s, 1);
      else
         break;
   }
   return s;
}

string TrimBoth(string s)
{
   s = TrimLeftStr(s);
   while(StringLen(s) > 0)
   {
      int last = StringLen(s) - 1;
      ushort c = StringGetCharacter(s, last);
      if(c == ' ' || c == '\n' || c == '\r' || c == '\t')
         s = StringSubstr(s, 0, last);
      else
         break;
   }
   return s;
}

bool FindJsonValueStart(string json, string key, int &startPos)
{
   string pattern = "\"" + key + "\":";
   int pos = StringFind(json, pattern);
   if(pos < 0)
      return false;

   startPos = pos + StringLen(pattern);
   while(startPos < StringLen(json))
   {
      ushort c = StringGetCharacter(json, startPos);
      if(c == ' ' || c == '\n' || c == '\r' || c == '\t')
         startPos++;
      else
         break;
   }
   return true;
}

bool ExtractJsonBool(string json, string key, bool &outVal)
{
   int start = 0;
   if(!FindJsonValueStart(json, key, start))
      return false;

   string sub = StringSubstr(json, start);
   if(StringFind(sub, "true") == 0)
   {
      outVal = true;
      return true;
   }
   if(StringFind(sub, "false") == 0)
   {
      outVal = false;
      return true;
   }
   return false;
}

bool ExtractJsonString(string json, string key, string &outVal)
{
   int start = 0;
   if(!FindJsonValueStart(json, key, start))
      return false;

   if(start >= StringLen(json) || StringGetCharacter(json, start) != '"')
      return false;

   start++;
   string val = "";
   for(int i = start; i < StringLen(json); i++)
   {
      ushort c = StringGetCharacter(json, i);
      if(c == '"')
      {
         outVal = val;
         return true;
      }
      if(c == '\\' && i + 1 < StringLen(json))
      {
         i++;
         ushort next = StringGetCharacter(json, i);
         val += ShortToString(next);
      }
      else
      {
         val += ShortToString(c);
      }
   }
   return false;
}

bool ExtractJsonNumber(string json, string key, double &outVal)
{
   int start = 0;
   if(!FindJsonValueStart(json, key, start))
      return false;

   string sub = StringSubstr(json, start);
   int end = -1;
   for(int i = 0; i < StringLen(sub); i++)
   {
      ushort c = StringGetCharacter(sub, i);
      bool okChar =
         (c >= '0' && c <= '9') ||
         c == '.' || c == '-' || c == '+' ||
         c == 'e' || c == 'E';

      if(!okChar)
      {
         end = i;
         break;
      }
   }

   string numStr = (end == -1) ? sub : StringSubstr(sub, 0, end);
   numStr = TrimBoth(numStr);
   if(StringLen(numStr) == 0)
      return false;

   outVal = StringToDouble(numStr);
   return true;
}



string JsonNumOrNA(string json, string key, int digits=1)
{
   double v = 0.0;
   if(!ExtractJsonNumber(json, key, v))
      return "n/a";
   return DoubleToString(v, digits);
}

string JsonStrOrNA(string json, string key)
{
   string v = "";
   if(!ExtractJsonString(json, key, v) || StringLen(v) == 0)
      return "n/a";
   return v;
}

void LogScoreBreakdown(string json, string bexSymbol)
{
   if(!InpLogScoreBreakdown)
      return;

   string stage          = JsonStrOrNA(json, "stage");
   string selectedSetup  = JsonStrOrNA(json, "selected_setup");
   string selectedSide   = JsonStrOrNA(json, "selected_side");
   string routeState     = JsonStrOrNA(json, "route_state");
   string mtfState       = JsonStrOrNA(json, "mtf_state");
   string confState      = JsonStrOrNA(json, "confidence_state");
   string baseScore      = JsonNumOrNA(json, "base_score", 1);
   string routeBias      = JsonNumOrNA(json, "route_bias", 1);
   string routedScore    = JsonNumOrNA(json, "routed_score", 1);
   string mtfBias        = JsonNumOrNA(json, "mtf_bias", 1);
   string finalScore     = JsonNumOrNA(json, "final_score", 1);
   string adaptiveMin    = JsonNumOrNA(json, "adaptive_min_confidence", 1);
   string confidence     = JsonNumOrNA(json, "confidence", 1);

   Print("BEX DEBUG: SCORE_BREAKDOWN symbol=", bexSymbol,
         " stage=", stage,
         " setup=", selectedSetup,
         " side=", selectedSide,
         " route_state=", routeState,
         " mtf_state=", mtfState,
         " conf_state=", confState,
         " base=", baseScore,
         " route_bias=", routeBias,
         " routed=", routedScore,
         " mtf_bias=", mtfBias,
         " final=", finalScore,
         " adaptive_min=", adaptiveMin,
         " confidence=", confidence);
}
int VolumeDigitsFromStep(double step)
{
   int digits = 0;
   double x = step;
   while(digits < 8)
   {
      double rounded = MathRound(x);
      if(MathAbs(x - rounded) < 0.0000001)
         break;
      x *= 10.0;
      digits++;
   }
   return digits;
}

double NormalizeVolumeToBroker(string symbol, double volume)
{
   double minLot  = SymbolInfoDouble(symbol, SYMBOL_VOLUME_MIN);
   double maxLot  = SymbolInfoDouble(symbol, SYMBOL_VOLUME_MAX);
   double stepLot = SymbolInfoDouble(symbol, SYMBOL_VOLUME_STEP);

   if(stepLot <= 0.0)
      stepLot = 0.01;

   volume = MathMax(minLot, MathMin(maxLot, volume));
   volume = MathFloor(volume / stepLot) * stepLot;
   volume = NormalizeDouble(volume, VolumeDigitsFromStep(stepLot));

   return volume;
}

bool SendBridgeRequest(string url, string &response, int &httpCode)
{
   char result[];
   char data[];
   string headers;
   int timeout = 8000;

   ArrayResize(data, 0);
   Print("BEX DEBUG: WebRequest starting... URL=", url);

   ResetLastError();
   httpCode = WebRequest("GET", url, "", timeout, data, result, headers);
   if(httpCode == -1)
   {
      Print("BEX DEBUG: WebRequest failed. Error=", GetLastError(), " URL=", url);
      return false;
   }

   response = CharArrayToString(result);
   Print("BEX DEBUG: HTTP code=", httpCode);

   if(httpCode != 200)
   {
      Print("BEX DEBUG: HTTP error body=", response);
      return false;
   }

   return true;
}

bool SendSimpleGet(string url)
{
   string body = "";
   int code = 0;
   bool ok = SendBridgeRequest(url, body, code);
   if(!ok)
      Print("BEX DEBUG: report/callback failed URL=", url);
   else if(InpVerboseJson)
      Print("BEX DEBUG: report response=", body);
   return ok;
}


void LogDecisionState(string summary, string detail="")
{
   if(!InpOnlyLogStateChanges)
   {
      if(StringLen(detail) > 0)
         Print(summary, " | ", detail);
      else
         Print(summary);
      return;
   }

   datetime now = TimeLocal();
   bool changed = (summary != g_lastDecisionSummary);
   bool cooled = ((now - g_lastDecisionAt) >= InpRepeatLogCooldownSec);
   if(changed || cooled)
   {
      if(StringLen(detail) > 0)
         Print(summary, " | ", detail);
      else
         Print(summary);
      g_lastDecisionSummary = summary;
      g_lastDecisionAt = now;
   }
}

double GetCurrentMarketPrice(string symbol, string side)
{
   double bid = SymbolInfoDouble(symbol, SYMBOL_BID);
   double ask = SymbolInfoDouble(symbol, SYMBOL_ASK);

   if(InpUseMidPrice && bid > 0.0 && ask > 0.0)
      return (bid + ask) / 2.0;

   if(side == "BUY")
      return ask;
   if(side == "SELL")
      return bid;

   if(bid > 0.0 && ask > 0.0)
      return (bid + ask) / 2.0;

   return 0.0;
}

void ReportExecution(string status,
                     string bexSymbol,
                     string brokerSymbol,
                     string side,
                     string fingerprint,
                     double lot,
                     double requestedEntry,
                     double fillPrice,
                     double sl,
                     double tp,
                     long retcode,
                     string message)
{
   if(!InpEnableExecutionReport)
      return;

   string url = InpBridgeBaseUrl + InpExecutionReportPath
      + "?symbol=" + UrlEncode(bexSymbol)
      + "&broker_symbol=" + UrlEncode(brokerSymbol)
      + "&status=" + UrlEncode(status)
      + "&side=" + UrlEncode(side)
      + "&fingerprint=" + UrlEncode(fingerprint)
      + "&lot=" + DoubleToString(lot, 2)
      + "&entry=" + DoubleToString(requestedEntry, 6)
      + "&fill_price=" + DoubleToString(fillPrice, 6)
      + "&sl=" + DoubleToString(sl, 6)
      + "&tp=" + DoubleToString(tp, 6)
      + "&retcode=" + IntegerToString((int)retcode)
      + "&message=" + UrlEncode(message);

   SendSimpleGet(url);
}

bool IsLocallyDuplicate(string fingerprint)
{
   if(StringLen(fingerprint) == 0)
      return false;

   datetime now = TimeLocal();
   if(fingerprint == g_lastFingerprint && (now - g_lastFingerprintAt) < InpLocalDuplicateCooldown)
      return true;

   return false;
}

void MarkLocalFingerprint(string fingerprint)
{
   if(StringLen(fingerprint) == 0)
      return;

   g_lastFingerprint = fingerprint;
   g_lastFingerprintAt = TimeLocal();
}

void TryExecuteFromBridge()
{
   Print("BEX DEBUG: TryExecuteFromBridge started");

   string bexSymbol = GetBexSymbolToQuery();

   if(StringLen(bexSymbol) == 0)
   {
      Print("BEX DEBUG: Resolved empty BEX symbol. chartSymbol=", _Symbol);
      return;
   }

   string brokerSymbol = GetBrokerSymbol(bexSymbol);
   Print("BEX DEBUG: chartSymbol=", _Symbol);
   Print("BEX DEBUG: useChartSymbol=", InpUseChartSymbol ? "true" : "false");
   Print("BEX DEBUG: bexSymbol=", bexSymbol);
   Print("BEX DEBUG: brokerSymbol=", brokerSymbol);

   if(!SymbolSelect(brokerSymbol, true))
   {
      Print("BEX DEBUG: Cannot select broker symbol: ", brokerSymbol);
      return;
   }

   double preMarketPrice = 0.0;
   if(InpSendMarketPrice)
   {
      preMarketPrice = GetCurrentMarketPrice(brokerSymbol, "");
      Print("BEX DEBUG: market_price=", DoubleToString(preMarketPrice, (int)SymbolInfoInteger(brokerSymbol, SYMBOL_DIGITS)));
   }

   string url = InpBridgeBaseUrl + "/prepare?symbol=" + UrlEncode(bexSymbol);
   if(InpSendMarketPrice && preMarketPrice > 0.0)
      url += "&market_price=" + DoubleToString(preMarketPrice, (int)SymbolInfoInteger(brokerSymbol, SYMBOL_DIGITS));

   Print("BEX DEBUG: Request URL=", url);

   string body = "";
   int httpCode = 0;
   if(!SendBridgeRequest(url, body, httpCode))
   {
      Print("BEX DEBUG: SendBridgeRequest failed");
      return;
   }

   if(InpVerboseJson)
      Print("BEX DEBUG: Response body=", body);

   bool ok = false;
   bool execute = false;
   if(!ExtractJsonBool(body, "ok", ok) || !ok)
   {
      Print("BEX DEBUG: Bridge returned not-ok: ", body);
      return;
   }

   if(!ExtractJsonBool(body, "execute", execute))
   {
      Print("BEX DEBUG: Bridge JSON missing execute: ", body);
      return;
   }

   string reason = "";
   ExtractJsonString(body, "reason", reason);

   if(!execute)
   {
      LogScoreBreakdown(body, bexSymbol);
      string summary = "BEX STATE: NO_TRADE";
      string detail = "reason=" + reason + " symbol=" + bexSymbol + " stage_response=" + body;
      LogDecisionState(summary, detail);
      return;
   }

   string side = "";
   string fingerprint = "";
   double lot = 0.0;
   double entry = 0.0;
   double sl = 0.0;
   double tp = 0.0;
   double confidence = 0.0;
   double ageMs = 0.0;

   if(!ExtractJsonString(body, "side", side) ||
      !ExtractJsonNumber(body, "lot", lot) ||
      !ExtractJsonNumber(body, "entry", entry) ||
      !ExtractJsonNumber(body, "sl", sl) ||
      !ExtractJsonNumber(body, "tp", tp))
   {
      Print("BEX DEBUG: Missing trade fields in bridge JSON: ", body);
      return;
   }

   ExtractJsonString(body, "fingerprint", fingerprint);
   ExtractJsonNumber(body, "confidence", confidence);
   ExtractJsonNumber(body, "age_ms", ageMs);

   if(ageMs > 0.0 && ageMs > (InpMaxAgeSeconds * 1000.0))
   {
      Print("BEX DEBUG: Signal too old. age_ms=", DoubleToString(ageMs, 0));
      ReportExecution("BLOCKED_STALE", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, 0.0, sl, tp, 0, "Local stale block");
      return;
   }

   if(IsLocallyDuplicate(fingerprint))
   {
      Print("BEX DEBUG: Local duplicate fingerprint blocked: ", fingerprint);
      ReportExecution("BLOCKED_DUPLICATE", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, 0.0, sl, tp, 0, "Local duplicate cooldown");
      return;
   }

   Print("BEX DEBUG: Parsed side=", side,
         " lot=", DoubleToString(lot, 4),
         " entry=", DoubleToString(entry, 6),
         " sl=", DoubleToString(sl, 6),
         " tp=", DoubleToString(tp, 6),
         " confidence=", DoubleToString(confidence, 1),
         " fingerprint=", fingerprint);

   if(InpOnePositionOnly && HasOpenPositionForSymbol(brokerSymbol))
   {
      Print("BEX DEBUG: Position already open for ", brokerSymbol, ". Skip.");
      ReportExecution("BLOCKED_OPEN_POSITION", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, 0.0, sl, tp, 0, "Open position exists");
      return;
   }

   if(InpSkipIfPendingExists && HasPendingOrderForSymbol(brokerSymbol))
   {
      Print("BEX DEBUG: Pending order already exists for ", brokerSymbol, ". Skip.");
      ReportExecution("BLOCKED_PENDING_ORDER", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, 0.0, sl, tp, 0, "Pending order exists");
      return;
   }

   lot = NormalizeVolumeToBroker(brokerSymbol, lot);
   Print("BEX DEBUG: Normalized lot=", DoubleToString(lot, VolumeDigitsFromStep(SymbolInfoDouble(brokerSymbol, SYMBOL_VOLUME_STEP))));

   if(lot <= 0.0)
   {
      Print("BEX DEBUG: Normalized lot invalid: ", DoubleToString(lot, 4));
      ReportExecution("BLOCKED_BAD_LOT", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, 0.0, sl, tp, 0, "Normalized lot <= 0");
      return;
   }

   trade.SetExpertMagicNumber(InpMagicNumber);
   trade.SetDeviationInPoints(InpSlippagePoints);

   double livePrice = GetCurrentMarketPrice(brokerSymbol, side);

   if(!InpAllowAutoTrade)
   {
      LogDecisionState("BEX STATE: SIGNAL_ONLY",
            "symbol=" + brokerSymbol + " side=" + side + " lot=" + DoubleToString(lot,4) + " conf=" + DoubleToString(confidence,1) + " fp=" + fingerprint);
      return;
   }

   bool sent = false;
   if(side == "BUY")
      sent = trade.Buy(lot, brokerSymbol, 0.0, sl, tp, "BEX BUY");
   else if(side == "SELL")
      sent = trade.Sell(lot, brokerSymbol, 0.0, sl, tp, "BEX SELL");
   else
   {
      Print("BEX DEBUG: Invalid side from bridge: ", side);
      ReportExecution("BLOCKED_BAD_SIDE", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, 0.0, sl, tp, 0, "Invalid side");
      return;
   }

   long retcode = trade.ResultRetcode();
   string retmsg = trade.ResultRetcodeDescription();
   double fillPrice = trade.ResultPrice();

   if(sent)
   {
      LogDecisionState("BEX STATE: ORDER_SENT",
            "symbol=" + brokerSymbol + " side=" + side + " lot=" + DoubleToString(lot,4) + " fill=" + DoubleToString(fillPrice,6) + " conf=" + DoubleToString(confidence,1) + " retcode=" + (string)retcode + " msg=" + retmsg);

      MarkLocalFingerprint(fingerprint);
      ReportExecution("FILLED", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, fillPrice, sl, tp, retcode, retmsg);
   }
   else
   {
      LogDecisionState("BEX STATE: ORDER_FAILED", "retcode=" + (string)retcode + " msg=" + retmsg + " symbol=" + brokerSymbol + " side=" + side);
      ReportExecution("REJECTED", bexSymbol, brokerSymbol, side, fingerprint, lot, entry, fillPrice, sl, tp, retcode, retmsg);
   }
}

//+------------------------------------------------------------------+
//| Expert initialization                                            |
//+------------------------------------------------------------------+
int OnInit()
{
   Print("BEX DEBUG: OnInit started");
   Print("BEX DEBUG: ChartSymbol=", _Symbol);
   Print("BEX DEBUG: UseChartSymbol=", InpUseChartSymbol ? "true" : "false");
   Print("BEX DEBUG: SymbolToQuery=", InpSymbolToQuery);
   if(InpUseChartSymbol && StringLen(TrimBoth(InpSymbolToQuery)) > 0)
      Print("BEX DEBUG: InpUseChartSymbol=true so SymbolToQuery is ignored");
   Print("BEX DEBUG: ResolvedBexSymbol=", GetBexSymbolToQuery());
   Print("BEX DEBUG: Bridge URL=", InpBridgeBaseUrl);
   Print("BEX DEBUG: Poll seconds=", InpPollSeconds);
   Print("BEX DEBUG: AllowAutoTrade=", InpAllowAutoTrade ? "true" : "false");
   Print("BEX DEBUG: LogScoreBreakdown=", InpLogScoreBreakdown ? "true" : "false");
   Print("BEX DEBUG: OnlyLogStateChanges=", InpOnlyLogStateChanges ? "true" : "false");
   Print("BEX DEBUG: SendMarketPrice=", InpSendMarketPrice ? "true" : "false");
   Print("BEX DEBUG: ReportExecution=", InpEnableExecutionReport ? "true" : "false");

   EventSetTimer(1);
   Print("BEX DEBUG: EventSetTimer done");
   return(INIT_SUCCEEDED);
}

//+------------------------------------------------------------------+
//| Expert deinitialization                                          |
//+------------------------------------------------------------------+
void OnDeinit(const int reason)
{
   Print("BEX DEBUG: OnDeinit called. reason=", reason);
   EventKillTimer();
}

//+------------------------------------------------------------------+
//| Timer                                                            |
//+------------------------------------------------------------------+
void OnTimer()
{
   datetime now = TimeLocal();
   if((now - g_lastPoll) < InpPollSeconds)
      return;

   g_lastPoll = now;
   TryExecuteFromBridge();
}

//+------------------------------------------------------------------+
//| Tick                                                             |
//+------------------------------------------------------------------+
void OnTick()
{
   // Timer-based EA by design.
}
