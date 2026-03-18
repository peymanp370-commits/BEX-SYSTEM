//+------------------------------------------------------------------+
//| BEX_POSITION_MANAGER.mq5                                        |
//| Early trade management for BEX system                           |
//+------------------------------------------------------------------+
#property strict

input int    ManageAfterMinutes = 20;
input double BE_R_Level         = 0.5;
input double Trail_R_Level      = 1.2;
input double BufferATRFactor    = 0.10;
input double TrailATRFactor     = 0.8;
input int    ATR_Period         = 14;

datetime lastCheck;

//+------------------------------------------------------------------+
double GetATR(string symbol)
{
   int handle = iATR(symbol, PERIOD_M15, ATR_Period);
   if(handle == INVALID_HANDLE)
      return 0;

   double atr[];
   if(CopyBuffer(handle,0,0,1,atr) <= 0)
      return 0;

   return atr[0];
}

//+------------------------------------------------------------------+
double CalculateR(double entry,double stop)
{
   return MathAbs(entry-stop);
}

//+------------------------------------------------------------------+
double ProfitR(string symbol,ENUM_POSITION_TYPE type,double entry,double stop)
{
   double price;

   if(type==POSITION_TYPE_BUY)
      price = SymbolInfoDouble(symbol,SYMBOL_BID);
   else
      price = SymbolInfoDouble(symbol,SYMBOL_ASK);

   double R = CalculateR(entry,stop);

   if(R==0)
      return 0;

   if(type==POSITION_TYPE_BUY)
      return (price-entry)/R;
   else
      return (entry-price)/R;
}

//+------------------------------------------------------------------+
void ManagePosition(ulong ticket)
{
   if(!PositionSelectByTicket(ticket))
      return;

   string symbol = PositionGetString(POSITION_SYMBOL);
   double entry  = PositionGetDouble(POSITION_PRICE_OPEN);
   double sl     = PositionGetDouble(POSITION_SL);
   double tp     = PositionGetDouble(POSITION_TP);
   long   type   = PositionGetInteger(POSITION_TYPE);
   datetime openTime = (datetime)PositionGetInteger(POSITION_TIME);

   int ageMinutes = (int)((TimeCurrent()-openTime)/60);

   double atr = GetATR(symbol);
   double buffer = atr * BufferATRFactor;

   double rProfit = ProfitR(symbol,(ENUM_POSITION_TYPE)type,entry,sl);

   //--- Move SL to BE
   if(ageMinutes >= ManageAfterMinutes && rProfit >= BE_R_Level)
   {
      double newSL;

      if(type==POSITION_TYPE_BUY)
         newSL = entry + buffer;
      else
         newSL = entry - buffer;

      if((type==POSITION_TYPE_BUY && newSL>sl) ||
         (type==POSITION_TYPE_SELL && newSL<sl))
      {
         trade.PositionModify(ticket,newSL,tp);
      }
   }

   //--- Trailing after 1.2R
   if(rProfit >= Trail_R_Level)
   {
      double trail = atr * TrailATRFactor;
      double newSL;

      if(type==POSITION_TYPE_BUY)
      {
         newSL = SymbolInfoDouble(symbol,SYMBOL_BID) - trail;
         if(newSL>sl)
            trade.PositionModify(ticket,newSL,tp);
      }
      else
      {
         newSL = SymbolInfoDouble(symbol,SYMBOL_ASK) + trail;
         if(newSL<sl)
            trade.PositionModify(ticket,newSL,tp);
      }
   }
}

//+------------------------------------------------------------------+
#include <Trade/Trade.mqh>
CTrade trade;

//+------------------------------------------------------------------+
void OnTick()
{
   if(TimeCurrent()==lastCheck)
      return;

   lastCheck = TimeCurrent();

   int total = PositionsTotal();

   for(int i=0;i<total;i++)
   {
      ulong ticket = PositionGetTicket(i);
      ManagePosition(ticket);
   }
}
//+------------------------------------------------------------------+