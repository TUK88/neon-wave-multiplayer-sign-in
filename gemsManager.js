'use strict';
const fs = require('fs');
const path = require('path');
const { DATA_DIR } = require('./authManager');
const DATA_FILE = path.join(DATA_DIR, 'player_coins.json');
const COINS_CONFIG = { DAILY_LOGIN_REWARD: 1, CONTINUE_STREAK_BONUS: 10, ABSENCE_FINE_PER_DAY: 2, STANDARD_WIN_REWARD: 5, TIME_TRIAL_DIVISOR: 190, ONE_V_ONE_DELTA: 15, PUBLIC_ROOM_PER_PLAYER: 5, STREAK_REPAIR_COST: 10 };
class GemsManager {
  constructor(filePath = DATA_FILE) { this.filePath=filePath; this.players=this._load(); this.settledMatches=new Set(); }
  _load(){try{return JSON.parse(fs.readFileSync(this.filePath,'utf8'))||{};}catch(_){return {};}}
  _save(){try{fs.mkdirSync(path.dirname(this.filePath),{recursive:true});const tmp=this.filePath+'.tmp';fs.writeFileSync(tmp,JSON.stringify(this.players,null,2),{mode:0o600});fs.renameSync(tmp,this.filePath);}catch(e){console.error('[CoinsManager] Save error:',e);}}
  getPlayer(id,name='Pilot'){
    id=String(id||'guest');
    if(!this.players[id]) this.players[id]={id,name:String(name||'Pilot').slice(0,24),coins:0,streak:0,lastActiveDay:null,wins:0,losses:0,repairAvailable:false,previousStreak:0,bestTrialDistance:0,unlockedLevel:1,lives:0,completedLevels:[]};
    else {const p=this.players[id];if(p.coins===undefined)p.coins=Number(p.gems)||0;p.coins=Math.trunc(Number(p.coins)||0);delete p.gems;if(p.repairAvailable===undefined)p.repairAvailable=false;if(p.unlockedLevel===undefined)p.unlockedLevel=1;if(p.bestTrialDistance===undefined)p.bestTrialDistance=0;if(!Array.isArray(p.completedLevels))p.completedLevels=[];if(name)p.name=String(name).slice(0,24);}
    this._save(); return this.players[id];
  }
  _day(date=new Date()){return date.toISOString().slice(0,10);}
  _diff(a,b){return Math.round((Date.parse(`${b}T00:00:00Z`)-Date.parse(`${a}T00:00:00Z`))/86400000);}
  processDailyLogin(id,name='Pilot',now=new Date()){
    const p=this.getPlayer(id,name),today=this._day(now);
    if(p.lastActiveDay===today)return this.dailyResult(p,0,'already_checked_in',`Streak active: Day ${p.streak}`);
    if(!p.lastActiveDay){p.streak=1;p.coins+=COINS_CONFIG.DAILY_LOGIN_REWARD;p.lastActiveDay=today;this._save();return this.dailyResult(p,1,'streak_started','Day 1 streak started! +1 coin');}
    const gap=this._diff(p.lastActiveDay,today);
    if(gap===1){p.streak+=1;p.coins+=COINS_CONFIG.DAILY_LOGIN_REWARD+COINS_CONFIG.CONTINUE_STREAK_BONUS;p.lastActiveDay=today;p.repairAvailable=false;p.previousStreak=0;p.repairDay=null;this._save();return this.dailyResult(p,11,'streak_continued',`Day ${p.streak} streak continued! +11 coins`);}
    const absentDays=Math.max(1,gap-1),fine=COINS_CONFIG.ABSENCE_FINE_PER_DAY*absentDays;
    p.previousStreak=p.streak;p.streak=0;p.coins-=fine;p.lastActiveDay=today;p.repairAvailable=true;p.repairDay=today;p.lastAbsenceDays=absentDays;this._save();
    return this.dailyResult(p,-fine,'streak_broken',`You missed ${absentDays} day(s). Streak reset; ${fine} coins deducted (2 × ${absentDays}). You can repair your streak today for 10 coins.`);
  }
  dailyResult(p,delta,status,message){return {clientId:p.id,coins:p.coins,delta,streak:p.streak,status,message,repairAvailable:!!p.repairAvailable,repairCost:COINS_CONFIG.STREAK_REPAIR_COST};}
  repairStreak(id,now=new Date()){const p=this.getPlayer(id);if(!p.repairAvailable||p.repairDay!==this._day(now))return {ok:false,player:p,message:'Streak repair is available only on the day you return.'};p.coins=Math.trunc(Number(p.coins)||0)-COINS_CONFIG.STREAK_REPAIR_COST;p.streak=Math.max(1,(Number(p.previousStreak)||0)+1);p.repairAvailable=false;p.previousStreak=0;p.repairDay=null;this._save();return {ok:true,player:p,message:`Streak repaired to Day ${p.streak}. 10 coins used.`};}
  setProgress(id,{bestTrialDistance,unlockedLevel,lives}){const p=this.getPlayer(id);if(Number.isFinite(Number(bestTrialDistance)))p.bestTrialDistance=Math.max(p.bestTrialDistance,Math.max(0,Math.floor(Number(bestTrialDistance))));if(Number.isFinite(Number(unlockedLevel)))p.unlockedLevel=Math.max(p.unlockedLevel,Math.min(10000,Math.max(1,Math.floor(Number(unlockedLevel)))));if(Number.isFinite(Number(lives)))p.lives=Math.max(0,Math.min(999,Math.floor(Number(lives))));this._save();return p;}
  spendCoins(id,amount){const p=this.getPlayer(id);const cost=Math.max(0,Math.floor(Number(amount)||0));if(p.coins<cost)return {ok:false,player:p};p.coins-=cost;this._save();return {ok:true,player:p};}
  addLives(id,amount){const p=this.getPlayer(id);const added=Math.max(0,Math.min(999,Math.floor(Number(amount)||0)));p.lives=Math.max(0,Math.min(999,(Number(p.lives)||0)+added));this._save();return p;}
  completeLevel(id,level){const p=this.getPlayer(id);const n=Math.max(1,Math.floor(Number(level)||1));p.completedLevels=p.completedLevels||[];if(p.completedLevels.includes(n))return {ok:true,duplicate:true,coins:p.coins,level:n};p.completedLevels.push(n);p.completedLevels=p.completedLevels.slice(-10000);p.coins=Math.trunc(Number(p.coins)||0)+20;this._save();return {ok:true,duplicate:false,coins:p.coins,level:n,reward:20};}
  claimGuestProgress(guestId,accountId){const guest=this.getPlayer(guestId);const account=this.getPlayer(accountId);if(guest.claimedBy)return {ok:true,duplicate:true,coins:account.coins,lives:account.lives||0,bestTrialDistance:account.bestTrialDistance||0,unlockedLevel:account.unlockedLevel||1};if(String(guestId)===String(accountId))return {ok:false};account.coins=Math.trunc(Number(account.coins)||0)+Math.max(0,Math.trunc(Number(guest.coins)||0));account.lives=Math.max(0,Math.min(999,(Number(account.lives)||0)+(Number(guest.lives)||0)));account.bestTrialDistance=Math.max(Number(account.bestTrialDistance)||0,Number(guest.bestTrialDistance)||0);account.unlockedLevel=Math.max(Number(account.unlockedLevel)||1,Number(guest.unlockedLevel)||1);guest.claimedBy=String(accountId);this._save();return {ok:true,duplicate:false,coins:account.coins,lives:account.lives,bestTrialDistance:account.bestTrialDistance,unlockedLevel:account.unlockedLevel};}
  resetCampaign(id){const p=this.getPlayer(id);p.unlockedLevel=1;p.lives=0;this._save();return p;}
  applyPenalty(id,amount,eventId){const p=this.getPlayer(id);p.penaltyEvents=p.penaltyEvents||[];const key=String(eventId||'').slice(0,80);if(key&&p.penaltyEvents.includes(key))return {ok:true,duplicate:true,player:p};p.coins-=Math.max(0,Math.floor(Number(amount)||0));if(key){p.penaltyEvents.push(key);p.penaltyEvents=p.penaltyEvents.slice(-100);}this._save();return {ok:true,duplicate:false,player:p};}
  settleMatch({matchId,mode,participants=[],winnerClientId=null}){
    if(matchId&&this.settledMatches.has(matchId))return {alreadySettled:true,results:{}};if(matchId)this.settledMatches.add(matchId);
    const m=String(mode||'race').toLowerCase(),results={};
    const entries=participants.map((p,i)=>({profile:this.getPlayer(p.clientId,p.name),playerNo:p.playerNo??i+1,distance:Math.max(0,Number(p.distance)||0)}));
    if(['trial','time-trial','time-run'].includes(m)){for(const {profile,distance} of entries){const earned=Math.floor(distance/COINS_CONFIG.TIME_TRIAL_DIVISOR);profile.coins+=earned;results[profile.id]={clientId:profile.id,coins:profile.coins,delta:earned,message:`Time Trial (${Math.floor(distance)}m): +${earned} coins`};}this._save();return {alreadySettled:false,mode:m,results};}
    if(m==='1v1'||m==='1v1-race'){for(const {profile} of entries){const win=profile.id===winnerClientId,before=profile.coins,raw=win?15:-15;profile.coins+=raw;const delta=profile.coins-before;if(win)profile.wins++;else profile.losses++;results[profile.id]={clientId:profile.id,coins:profile.coins,delta,message:win?`1v1 Victory! +${delta} coins`:`1v1 Defeat! ${delta} coins`};}this._save();return {alreadySettled:false,mode:m,results};}
    if(m==='public'||m==='public-room'){const losers=entries.filter(e=>e.profile.id!==winnerClientId),winner=entries.find(e=>e.profile.id===winnerClientId);for(const {profile,playerNo} of losers){profile.coins-=5;profile.losses++;results[profile.id]={clientId:profile.id,playerNo,coins:profile.coins,delta:-5,message:'Public Room Loss: -5 coins'};}if(winner){const gain=losers.length*5;winner.profile.coins+=gain;winner.profile.wins++;results[winner.profile.id]={clientId:winner.profile.id,playerNo:winner.playerNo,coins:winner.profile.coins,delta:gain,message:`1st Place! +${gain} coins`};}this._save();return {alreadySettled:false,mode:m,results};}
    for(const {profile} of entries){const win=profile.id===winnerClientId,delta=win?5:0;profile.coins+=delta;if(win)profile.wins++;results[profile.id]={clientId:profile.id,coins:profile.coins,delta,message:win?(m==='levels'?'Level clear reward: +5 coins':'Victory! +5 coins'):'Match Finished (+0 coins)'};}this._save();return {alreadySettled:false,mode:m,results};
  }
}
module.exports={GemsManager,COINS_CONFIG};
