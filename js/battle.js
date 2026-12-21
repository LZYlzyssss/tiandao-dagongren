/* ================= 天道打工人 · 战斗引擎 v3 =================
  三时刻（敌 85% / 60% / 30% 血）· 敌人意图（强攻/蓄力/守势）· 读招克制
  11 种神格主动技 · 技能冷却 · 好感五档援助 · 壳神神位减伤 · 侵蚀幻觉
  共鸣（耗神/控制/灼烧/真伤/治疗护盾）· 免死被动 · 四系克制
  接口：Battle.run(node, ctx) -> 'win' | 'flee' | 'dead'
  ============================================================ */
const sleep = ms => new Promise(r=>setTimeout(r, ms*((typeof Battle!=='undefined'&&Battle._speed)||1)));
const rnd = (a,b)=> a + Math.random()*(b-a);
const clamp = (v,a,b)=> Math.max(a,Math.min(b,v));

/* 意图→克制动作映射（玩家用对应类型/动作时获 +40% 伤害或 −50% 承伤） */
const INTENT_INFO = {
  qiang: { name:'强攻', desc:'下回合重击，宜护盾/守势化解' },
  xu:    { name:'蓄力', desc:'正在积蓄，宜震骇/雷控打断' },
  shou:  { name:'守势', desc:'举盾减伤，宜易伤/灼烧/真伤破防' },
  mixed: { name:'游斗', desc:'无明显倾向' },
};
/* 克制判定：某主动技类型是否克制当前意图 */
const COUNTER = {
  qiang: { skill:['shield','heal','nukeHeal','percentHeal'], dmgReduce:0.5 },
  xu:    { skill:['control','nukeStun','percentStun'], bonus:0.4 },
  shou:  { skill:['vuln','burn','percentStun','percentHeal','nuke'], bonus:0.4 },
};

const Battle = {
  /** @param {object} node {enemy, scale}
   *  @param {object} ctx {atkBuff, shield, enemyAtk, enemyVuln, intro, log[]}
   *  @returns {'win'|'flee'|'dead'} */
  async run(node, ctx){
    const s = Game.s, st = Stats.cur();

    /* ---- 玩家快照 ---- */
    const p = {
      maxHp: st.maxHp, hp: s.hp,
      maxMp: st.maxMp, mp: st.maxMp,
      atk: Math.round(st.atk * (1 + (ctx.atkBuff||0))),
      def: st.def, crit: st.crit, critDmg: st.critDmg, lifesteal: st.lifesteal,
      trueDmg: st.trueDmg||0, burnDot: st.burnDot||0, burnRound: st.burnRound||0,
      healShield: st.healShield||0, cleanseHeal: st.cleanseHeal||0,
      regen: st.regen||0, mpCost: st.mpCost||1, ctrlBonus: st.ctrlBonus||0,
      dmgReduce: st.dmgReduce||0,
      shield: 0,
      stunProc: st.stunProc, healStart: st.healStart,
      burnOnHit: st.burnOnHit||0,
      zhanshen: !!st.zhanshen,
      sets: st.sets||{},
      saves: (st.saves||[]).map(sv=>({...sv, used:false})),
      guard:false,
    };
    /* 可催动的觉醒神格（含融合） */
    p.skillIds = s.equipped.filter(id=>s.gh[id] && s.gh[id].awakened && s.gh[id].sleep<=0);
    p.cooldowns = {};          // id -> 剩余冷却回合
    p.passiveGh = p.skillIds.slice();

    if(st.healStart){
      const h = Math.round(p.maxHp*st.healStart);
      p.hp = clamp(p.hp+h, 0, p.maxHp);
    }
    if(ctx.shield) p.shield += Math.round(p.maxHp*ctx.shield);

    /* ---- 敌方快照 ---- */
    const t = ENEMIES[node.enemy];
    const scale = node.scale || 1;
    const e = {
      id:node.enemy, name:node.name||t.name, icon:t.icon, tint:t.tint,
      kind:t.kind, tier:t.tier,
      maxHp: Math.round(t.hp*scale), hp:0,
      atk: Math.round(t.atk*(1+(scale-1)*0.7)*(1+(ctx.enemyAtk||0))),
      def:t.def, crit:t.crit||0, lifesteal:t.lifesteal||0,
      weak:t.weak||[], resist:t.resist||{},
      intent:t.intent||'mixed', intentNext:'mixed',
      traits:t.traits||{}, shell:!!t.shell,
      divineReduce:(t.traits&&t.traits.divineReduce)||0,
      burnFx:t.burnFx||'黑焰', hpLabel:t.hpLabel||'气血', deathFx:t.deathFx||'黑烟',
      burn:0, burnDmg:0, stun:0, vulnTurns:0, vulnFixed: ctx.enemyVuln?1.5:1,
      shielding:false, charging:false,
      poise:0, poiseMax:0, broken:0,
      phase:1,
    };
    e.hp = e.maxHp;
    /* 架势值：约两成半气血量，打空即架势崩解（硬直一回合 + 易伤） */
    e.poiseMax = Math.max(30, Math.round(e.maxHp*0.24));
    e.poise = e.poiseMax;
    /* 意图选择器 */
    const rollIntent = (enemy)=>{
      const base=enemy.intent||'mixed';
      if(base==='mixed' || Math.random()<0.25){
        const pool=['qiang','xu','shou','mixed'];
        return pool[Math.floor(Math.random()*pool.length)];
      }
      return base;
    };
    /* 决定首个意图 */
    e.intentNext = rollIntent(e);

    /* 阴兵 */
    const hasGuardsFirst = s.soldiers.includes('xiaojiang');
    const hasBlock = s.soldiers.includes('duwei');

    /* 呼神次数：按当前工单神明好感档预置（相熟1/信重2/莫逆2/生死3；无工单神明则本场无呼神） */
    let _aidG0=null;
    try{ const _gm=(typeof UI!=='undefined'&&UI.mission)?UI.mission():null; _aidG0=_gm?_gm.god:null; }catch(_){}
    const B = {
      p,e, round:0, log:[],
      finished:false, fled:false, playerDown:false,
      aidLeft: _aidG0 ? (AID_CHARGES[Game.aidLevelOf(_aidG0)]||0) : 0,
      aidGod:null, comboUsed:false, guardAidUsed:false,
      chain:0, lastPath:null, auto:false, speed:1,
    };
    /* 战斗偏好（自动托管 / 倍速）本地记忆 */
    try{
      B.auto  = localStorage.getItem('td_bt_auto')==='1';
      B.speed = localStorage.getItem('td_bt_speed')==='2' ? 2 : 1;
    }catch(err){}
    Battle._speed = B.speed===2 ? 0.45 : 1;

    const addLog = (html, cls)=>{
      B.log.push({html, cls:cls||''});
      if(B.log.length>8) B.log.shift();
    };
    const isHalluc = ()=> st.halluc>0 && Math.random()<st.halluc;

    /* 钟馗套装「辨鬼/啖鬼」：对鬼类敌人攻击系数提升（覆盖普攻与攻系神通） */
    {
      const zk=(p.sets&&p.sets.zhongkui)||0;
      if(zk>=2 && e.kind==='gui'){
        const mul=zk>=3?0.30:0.15;
        p.atk=Math.round(p.atk*(1+mul));
        addLog(`噬鬼灯青焰大盛——「啖鬼行头」对鬼类之敌，攻击提升 ${Math.round(mul*100)}%！`,'lg-sys');
      }
      /* 二郎神套装「细犬搜山」：三件套对妖类敌人攻击系数提升 */
      const el=(p.sets&&p.sets.erlang)||0;
      if(el>=3 && e.kind==='yao'){
        p.atk=Math.round(p.atk*1.30);
        addLog('天眼符竖瞳睁开——「清源天眼·细犬搜山」对妖类之敌，攻击提升 30%！','lg-sys');
      }
    }

    /* ---- 神明套装通用特效层（后续批次套装统一走此处；hook 白名单见 SET_BONUS） ---- */
    const setHook = {};
    Object.entries(p.sets||{}).forEach(([sid,n])=>{
      const sb=SET_BONUS[sid]; if(!sb) return;
      const b = n>=3 ? sb.three : (n>=2 ? sb.two : null);
      if(b && b.hook) setHook[b.hook]=true;
    });
    {
      const km = (h15,h30,kind)=> (setHook[h30]&&e.kind===kind)?0.30 : (setHook[h15]&&e.kind===kind)?0.15 : 0;
      const mul = km('vsHun15','vsHun30','hun') || km('vsGui15','vsGui30','gui') || km('vsYao15','vsYao30','yao');
      if(mul>0){
        p.atk=Math.round(p.atk*(1+mul));
        addLog(`套装特效感应敌形——对${e.kind==='hun'?'魂':e.kind==='gui'?'鬼':'妖'}类之敌，攻击提升 ${Math.round(mul*100)}%！`,'lg-sys');
      }
    }

    /* ---------- 架势（破防）与连携 ---------- */
    /* 打空架势 → 敌硬直一回合 + 易伤，形成输出窗口 */
    const breakFoe = ()=>{
      e.broken = 1;
      e.poise = e.poiseMax;
      e.vulnTurns = Math.max(e.vulnTurns, 2);
      addLog(`「${e.name}」架势崩解，门户大开——下一回合硬直，且所受伤害加重！`,'lg-good');
      if(typeof UI!=='undefined'){
        if(UI.announce) UI.announce('破 势', 'var(--cinnabar-deep)');
        if(UI.flash) UI.flash('foe','hit');
      }
      if(typeof FX!=='undefined') FX.shake();
    };
    const poiseHit = (v)=>{
      if(!(v>0) || e.hp<=0 || e.broken>0) return;
      e.poise = Math.max(0, e.poise - v);
      if(e.poise<=0) breakFoe();
    };
    /* 连携：连续使用不同系神通，每层 +8% 杀伤（上限三层） */
    const chainStep = (path)=>{
      if(!path) return;
      if(B.lastPath && B.lastPath!==path){
        B.chain = Math.min(3, B.chain+1);
        const n1=PATHS[B.lastPath]?PATHS[B.lastPath].name:B.lastPath;
        const n2=PATHS[path]?PATHS[path].name:path;
        addLog(`—— 连携 ×${B.chain}：${n1} → ${n2}，两系相济 ——`,'lg-good');
      }else if(B.lastPath===path){
        B.chain = 0;
      }
      B.lastPath = path;
    };

    /* ---------- 四系克制系数（敌方 kind vs 行动系别） ---------- */
    const elemMul = (path)=>{
      if(!path) return 1;
      if(e.weak.includes(path)) return 1.4;
      if(e.resist && e.resist[path]) return 1 - e.resist[path];
      return 1;
    };
    /* 壳神减伤：常规伤害−divineReduce；真伤(percent系)无视；斩神(zhanshen)无视 */
    const shellMul = (isTrue)=>{
      if(!e.shell || isTrue || p.zhanshen) return 1;
      return 1 - (e.divineReduce||0);
    };

    /* ---------- 玩家普攻 ---------- */
    const playerStrike = async (mult=1, path, opts={})=>{
      if(typeof SFX!=='undefined') SFX.play('swing');
      if(typeof UI!=='undefined' && UI.lunge) UI.lunge('player');
      /* 普攻打断连携链（连携只认神通） */
      if(!opts.silent){ B.chain=0; B.lastPath=null; }
      if(e.stun>0){ /* 敌人震骇不影响玩家 */ }
      const isCrit = Math.random() < p.crit;
      const vulnMul = (e.vulnTurns>0 || e.vulnFixed>1) ? 1.5 : 1;
      /* 二郎神套装「天眼」：两件套对易伤中的敌人攻击 +18% */
      const elVuln = (p.sets&&p.sets.erlang>=2 && (e.vulnTurns>0||e.vulnFixed>1)) ? 1.18 : 1;
      const el = elemMul(path);
      const sh = e.shielding ? 0.5 : 1;
      let dmg = Math.max(1, Math.round((p.atk*mult*rnd(0.9,1.1) - e.def*0.45) * vulnMul * elVuln * el * sh * (isCrit?p.critDmg:1)));
      if(isHalluc()){ dmg = Math.round(dmg*0.85); }
      e.hp = Math.max(0, e.hp-dmg);
      const life = p.lifesteal;
      let h = 0;
      if(life>0){ h=Math.round(dmg*life); p.hp=clamp(p.hp+h,0,p.maxHp); }
      if(!opts.silent) addLog(`你出手，${isCrit?'<b>暴击！</b>':''}造成 <b>${dmg}</b> 点伤害${h?`，汲取 ${h} 点生机`:''}`, 'lg-good');
      if(!opts.silent && e.hp>0) poiseHit(Math.round(p.atk*0.55));
      if(typeof SFX!=='undefined') SFX.play(isCrit?'crit':'hit');
      UI.flash('foe','hit'); UI.floatFoe(`-${dmg}`, isCrit?'#c03c2e':'#5c5347');
      if(typeof FX!=='undefined') FX.comboHit();
      if(isCrit) await sleep(120);
      /* 锁魂链 */
      if(p.stunProc && Math.random()<p.stunProc && e.hp>0 && !(e.traits&&e.traits.stunImmune)){
        e.stun = Math.max(e.stun,1);
        addLog('锁魂链缠上敌魂，它动弹不得！','lg-sys');
      }
      /* 神火印：命中点燃 */
      if(p.burnOnHit && e.hp>0 && e.burn<=0 && Math.random()<p.burnOnHit){
        e.burn = 2 + p.burnRound; e.burnDmg = Math.round(p.atk*0.3*(1+p.burnDot));
        addLog(`神火印火星溅出，点燃了「${e.name}」（每回合 ${e.burnDmg}，${e.burn} 回合）！`,'lg-sys');
      }
      /* 关羽套装「拖刀计」：三件套暴击后 40% 概率回锋追斩（60% 攻击，吃同次易伤/克制/守势系数） */
      if(p.sets&&p.sets.guanyu>=3 && isCrit && e.hp>0 && Math.random()<0.4){
        const fd=Math.max(1, Math.round(p.atk*0.6*rnd(0.9,1.1)*vulnMul*elVuln*el*sh));
        e.hp=Math.max(0, e.hp-fd);
        addLog(`青龙偃月回锋——「武圣行头·拖刀计」追斩 <b>${fd}</b> 点伤害！`,'lg-good');
        UI.floatFoe(`-${fd}`,'#c03c2e');
        if(typeof SFX!=='undefined') SFX.play('crit');
        await sleep(150);
      }
      /* 孙悟空套装「法天象地」：三件套普攻后 30% 概率追加两连击（各 45% 攻击，吃同次系数） */
      if(p.sets&&p.sets.sunwukong>=3 && e.hp>0 && Math.random()<0.3){
        for(let i=0;i<2;i++){
          if(e.hp<=0) break;
          const sd=Math.max(1, Math.round(p.atk*0.45*rnd(0.9,1.1)*vulnMul*elVuln*el*sh));
          e.hp=Math.max(0, e.hp-sd);
          addLog(`身外身法拔毫毛——「齐天行头·法天象地」第 ${['一','二'][i]} 棒追击 <b>${sd}</b> 点伤害！`,'lg-good');
          UI.floatFoe(`-${sd}`,'#c03c2e');
          if(typeof SFX!=='undefined') SFX.play('hit');
          await sleep(130);
        }
      }
      /* 通用套装层：critFollow（暴击后 40% 概率追击 60% 攻击） */
      if(setHook['critFollow'] && isCrit && e.hp>0 && Math.random()<0.4){
        const fd=Math.max(1, Math.round(p.atk*0.6*rnd(0.9,1.1)*vulnMul*elVuln*el*sh));
        e.hp=Math.max(0, e.hp-fd);
        addLog(`套装特效迸发——回锋追击 <b>${fd}</b> 点伤害！`,'lg-good');
        UI.floatFoe(`-${fd}`,'#c03c2e');
        if(typeof SFX!=='undefined') SFX.play('crit');
        await sleep(140);
      }
      /* 通用套装层：combo（普攻后 30% 概率追加两连击，各 45% 攻击） */
      if(setHook['combo'] && e.hp>0 && Math.random()<0.3){
        for(let i=0;i<2;i++){
          if(e.hp<=0) break;
          const sd=Math.max(1, Math.round(p.atk*0.45*rnd(0.9,1.1)*vulnMul*elVuln*el*sh));
          e.hp=Math.max(0, e.hp-sd);
          addLog(`套装特效连绵——第 ${['一','二'][i]} 段追击 <b>${sd}</b> 点伤害！`,'lg-good');
          UI.floatFoe(`-${sd}`,'#c03c2e');
          if(typeof SFX!=='undefined') SFX.play('hit');
          await sleep(120);
        }
      }
    };

    /* ---------- 敌人行动 ---------- */
    const enemyAct = async ()=>{
      if(e.broken>0){
        e.broken--;
        addLog(`「${e.name}」架势崩解未复，招式散乱，无法还手！`,'lg-good');
        if(e.broken<=0){ e.poise = e.poiseMax; addLog(`「${e.name}」稳住下盘，重新立起架势。`,'lg-sys'); }
        return;
      }
      if(e.stun>0){ e.stun--; addLog(`「${e.name}」被震骇，无法行动。`,'lg-sys'); return; }
      if(typeof UI!=='undefined' && UI.lunge) UI.lunge('foe');
      e.intent = e.intentNext;
      const isCrit = Math.random() < e.crit;
      let dmg = 0, tag='', waitMul = 1;
      /* 意图行为 */
      if(e.intent==='xu'){
        /* 蓄力：本回合不攻击，下回合加倍 */
        e.charging = true;
        if(typeof SFX!=='undefined') SFX.play('charge');
        addLog(`「${e.name}」正在【蓄力】，气息暴涨——下回合必有重击！`,'lg-bad');
        e.intentNext = 'qiang';   // 蓄力后必强攻
        return;
      }
      if(e.intent==='shou'){
        e.shielding = true;
        e.hp = clamp(e.hp + Math.round(e.maxHp*0.05), 0, e.maxHp);
        if(typeof SFX!=='undefined') SFX.play('shield');
        addLog(`「${e.name}」摆出【守势】，周身浮起护体之气，还回了点神元。`,'lg-bad');
        tag='（守势）';
      }
      if(e.intent==='qiang'){
        const mul = e.charging ? 2.2 : 1.6;
        e.charging = false;
        dmg = Math.max(1, Math.round((e.atk*mul*rnd(0.9,1.1) - p.def*0.45) * (isCrit?2:1)));
        tag = e.charging?'（蓄力爆发！）':(isCrit?'（狠招！）':'');
      }else{
        /* mixed 普通一击 */
        dmg = Math.max(1, Math.round((e.atk*rnd(0.9,1.1) - p.def*0.45) * (isCrit?2:1)));
        tag = isCrit?'（狠招！）':'';
      }
      /* 阴兵挡刀 */
      if(hasBlock && Math.random()<0.2){ dmg = Math.round(dmg*0.5); addLog('阴兵小将挺枪挡在你身前，替你挡下半数攻势！','lg-sys'); }
      /* 玩家百分比减伤 */
      if(p.dmgReduce>0) dmg = Math.max(1, Math.round(dmg*(1-p.dmgReduce)));
      /* 关键时刻「凝神接战」的守势减伤 */
      if(p._guard && p._guard<1) dmg = Math.max(1, Math.round(dmg*p._guard));
      /* 本回合「守势」：化解六成来势 */
      if(p.guard){ dmg = Math.max(1, Math.round(dmg*0.4)); tag += '（被你守势化解）'; }
      /* 护盾 */
      if(p.shield>0){ const ab = Math.min(p.shield,dmg); p.shield-=ab; dmg-=ab; }
      p.hp = Math.max(0,p.hp-dmg);
      addLog(`「${e.name}」${tag}反击，造成 <b>${dmg}</b> 点伤害`, 'lg-bad');
      if(typeof SFX!=='undefined') SFX.play('hurt');
      UI.flash('player','hit'); UI.floatPlayer(`-${dmg}`,'#c03c2e');
      if(typeof FX!=='undefined'){ FX.comboReset(); FX.bloodScreen(); }
      /* 敌方特性 */
      if(e.lifesteal>0 && e.hp>0){ e.hp=clamp(e.hp+Math.round(dmg*e.lifesteal),0,e.maxHp); }
      if(e.traits.burnHit && Math.random()<e.traits.burnHit){
        const fx=Math.round(e.atk*0.4); p.hp=Math.max(0,p.hp-fx);
        addLog(`${e.burnFx}溅到你身上，追加 ${fx} 点伤害。`,'lg-bad');
        UI.floatPlayer(`-${fx}`,'#d2571c');
      }
      /* 守势只持续一回合 */
      e.shielding = false;
      /* 决定下回合意图（蓄力后已固定为强攻） */
      if(e.intentNext==='qiang' && e.intent==='xu'){ /* 蓄力→强攻已设定 */ }
      else { e.intentNext = rollIntent(e); }
    };

    /* ---------- 祭法宝（11 种主动技 + 冷却） ---------- */
    const castSkill = async (id)=>{
      const g = GODHOODS[id], a = g.active;
      if(p.mp < a.cost){ UI.toast('神力不足'); return false; }
      if((p.cooldowns[id]||0)>0){ UI.toast(`「${g.name}」冷却中（${p.cooldowns[id]}回合）`); return false; }
      p.mp -= a.cost;
      p.cooldowns[id] = a.cd||0;
      if(typeof SFX!=='undefined') SFX.play('cast');
      UI.flash('player','cast');
      addLog(`你催动神格「${g.name}」——<b>${a.name}</b>！`,'lg-sys');
      if(typeof UI!=='undefined' && UI.announce) UI.announce(a.name, 'var(--purple)');
      await sleep(250);

      /* 连携：换系接招叠威能（三层上限），并把系数落到本次全部伤害公式里 */
      chainStep(g.path);
      const chainMul = 1 + 0.08*B.chain;
      const _atk0 = p.atk;
      p.atk = Math.round(p.atk*chainMul);

      const isTrue = a.type==='percentStun' || a.type==='percentHeal';
      const vulnMul = (e.vulnTurns>0 || e.vulnFixed>1) ? 1.5 : 1;
      const el = elemMul(g.path);
      /* 读招克制：技能类型是否克制当前意图 */
      const ci = COUNTER[e.intentNext] || COUNTER[e.intent];
      let counter = 1;
      if(ci && ci.skill && ci.skill.includes(a.type)){
        counter = 1 + (ci.bonus||0);
        addLog(`—— 读招克制！「${INTENT_INFO[e.intentNext]?.name||e.intent}」被你一招破去 ——`,'lg-good');
      }

      /* 神通专属特效：按类型分派墨爆/震屏/暴闪（先炸开，伤害数字随出）
         攻伐=紫墨重震  点破=金墨  灼烧=橙焰  勾魂真伤=紫黑+暴闪  雷控=青雷+暴闪  回生/护体=松绿/靛蓝 */
      if(typeof FX!=='undefined'){
        const _heal=/^(shield|heal|cleanse)$/.test(a.type);
        const _c={nuke:'#7a2d8c',nukeStun:'#7a2d8c',vuln:'#c9962f',nukeHeal:'#2e6f8e',shield:'#2e6f8e',heal:'#477a5a',burn:'#d2571c',percentStun:'#6b4a8c',percentHeal:'#6b4a8c',control:'#2e6f9e',cleanse:'#477a5a'}[a.type];
        if(_c) FX.splash(_heal?'player':'foe',_c);
        if(/^(nukeHeal|percentHeal)$/.test(a.type)) FX.splash('player','#477a5a');
        if(/^(nuke|nukeStun|burn|control|percentStun)$/.test(a.type)){ FX.shake(); UI.flash('foe','cast'); }
        if(/^(nukeStun|percentStun|control)$/.test(a.type)) FX.critFlash();
      }

      switch(a.type){
        case 'nuke':{
          let dmg=Math.max(1,Math.round((p.atk*a.mult*rnd(0.95,1.05)-e.def*0.45)*vulnMul*el*counter*shellMul(false)));
          if(e.shielding) dmg=Math.round(dmg*0.5);
          e.hp=Math.max(0,e.hp-dmg); UI.floatFoe(`-${dmg}`,'#7a2d8c');
          addLog(`棒影如山，造成 <b>${dmg}</b> 点伤害。`,'lg-good'); break;
        }
        case 'nukeStun':{
          let dmg=Math.max(1,Math.round((p.atk*a.mult*rnd(0.95,1.05)-e.def*0.45)*vulnMul*el*counter*shellMul(false)));
          if(e.shielding) dmg=Math.round(dmg*0.5);
          e.hp=Math.max(0,e.hp-dmg);
          if(!(e.traits&&e.traits.stunImmune)){ e.stun=Math.max(e.stun,(a.rounds||1)+p.ctrlBonus); e.charging=false; }
          UI.floatFoe(`-${dmg}`,'#7a2d8c');
          addLog(`天翻地覆，造成 <b>${dmg}</b> 点伤害，敌人被震骇${e.stun?` ${e.stun} 回合`:''}！`,'lg-good'); break;
        }
        case 'vuln':{
          let dmg=Math.max(1,Math.round((p.atk*a.mult-e.def*0.45)*el*counter*shellMul(false)));
          if(e.shielding) dmg=Math.round(dmg*0.5);
          e.hp=Math.max(0,e.hp-dmg); e.vulnTurns=(a.vuln||2); e.shielding=false;
          UI.floatFoe(`-${dmg}`,'#c9962f');
          addLog(`破绽毕露，造成 ${dmg} 点伤害，敌人 ${e.vulnTurns} 回合内承伤+50%。`,'lg-good'); break;
        }
        case 'nukeHeal':{
          let dmg=Math.max(1,Math.round((p.atk*a.mult*rnd(0.95,1.05)-e.def*0.45)*vulnMul*el*counter*shellMul(false)));
          if(e.shielding) dmg=Math.round(dmg*0.5);
          const h=Math.round(p.maxHp*a.heal*(1+p.healShield));
          e.hp=Math.max(0,e.hp-dmg); p.hp=clamp(p.hp+h,0,p.maxHp);
          UI.floatFoe(`-${dmg}`,'#2e6f8e'); UI.floatPlayer(`+${h}`,'#477a5a');
          addLog(`圣光贯体，造成 <b>${dmg}</b> 点伤害，回复 ${h} 点生命。`,'lg-good'); break;
        }
        case 'shield':{
          const sh=Math.round(p.maxHp*a.shield*(1+p.healShield)); p.shield+=sh;
          UI.floatPlayer(`护盾+${sh}`,'#2e6f8e');
          addLog(`光盾张开，获得 ${sh} 点护盾。`,'lg-sys'); break;
        }
        case 'heal':{
          const h=Math.round(p.maxHp*a.heal*(1+p.healShield));
          p.hp=clamp(p.hp+h,0,p.maxHp); UI.floatPlayer(`+${h}`,'#477a5a');
          addLog(`灵气涌动，回复 <b>${h}</b> 点生命。`,'lg-good'); break;
        }
        case 'burn':{
          let dmg=Math.max(1,Math.round((p.atk*a.mult*rnd(0.9,1.1)-e.def*0.45)*el*counter*shellMul(false)));
          if(e.shielding) dmg=Math.round(dmg*0.5);
          e.hp=Math.max(0,e.hp-dmg);
          e.burn=(a.burnRounds||3)+p.burnRound; e.burnDmg=Math.round(p.atk*a.burnPct*(1+p.burnDot));
          e.shielding=false;
          UI.floatFoe(`-${dmg}`,'#d2571c');
          addLog(`风火缠身，造成 ${dmg} 点伤害并点燃敌人（每回合 ${e.burnDmg}，${e.burn} 回合）。`,'lg-good'); break;
        }
        case 'percentStun':{
          const base=Math.round(e.maxHp*a.pct);
          const dmg=Math.round(base*(1+p.trueDmg)*shellMul(true));
          e.hp=Math.max(0,e.hp-dmg);
          if(!(e.traits&&e.traits.stunImmune)){ e.stun=Math.max(e.stun,(a.rounds||1)+p.ctrlBonus); e.charging=false; }
          UI.floatFoe(`-${dmg}`,'#7a5a8c');
          addLog(`朱笔落魂，造成 <b>${dmg}</b> 点真实伤害${e.stun?`并震骇 ${e.stun} 回合`:''}。`,'lg-good'); break;
        }
        case 'percentHeal':{
          const base=Math.round(e.maxHp*a.pct);
          const dmg=Math.round(base*(1+p.trueDmg)*shellMul(true));
          const h=Math.round(p.maxHp*a.heal*(1+p.healShield));
          e.hp=Math.max(0,e.hp-dmg); p.hp=clamp(p.hp+h,0,p.maxHp);
          UI.floatFoe(`-${dmg}`,'#7a5a8c'); UI.floatPlayer(`+${h}`,'#477a5a');
          addLog(`终审已下，造成 <b>${dmg}</b> 点真实伤害，回复 ${h} 点生命。`,'lg-good'); break;
        }
        case 'control':{
          let dmg=Math.max(1,Math.round((p.atk*(a.mult||1.2)-e.def*0.45)*el*counter*shellMul(false)));
          if(e.shielding) dmg=Math.round(dmg*0.5);
          e.hp=Math.max(0,e.hp-dmg);
          if(!(e.traits&&e.traits.stunImmune)){ e.stun=Math.max(e.stun,(a.ctrlRounds||1)+p.ctrlBonus); e.charging=false; }
          e.vulnTurns=Math.max(e.vulnTurns,2);
          UI.floatFoe(`-${dmg}`,'#2e6f9e');
          addLog(`雷霆贯体，造成 ${dmg} 点伤害，敌人被雷控 ${e.stun} 回合并露出破绽。`,'lg-good'); break;
        }
        case 'cleanse':{
          e.burn=0; /* 净化自身异常（此处简化为解除敌方对己的灼烧标记） */
          let h=0;
          if(a.heal){ h=Math.round(p.maxHp*a.heal*(1+p.healShield)); p.hp=clamp(p.hp+h,0,p.maxHp); }
          if(p.cleanseHeal>0){ const h2=Math.round(p.maxHp*p.cleanseHeal); p.hp=clamp(p.hp+h2,0,p.maxHp); h+=h2; }
          if(h) UI.floatPlayer(`+${h}`,'#477a5a');
          addLog(`清心净神，驱除缠身邪气${h?`，回复 ${h} 点生命`:''}。`,'lg-good'); break;
        }
        default:
          addLog(`「${g.name}」的神通暂未显化。`,'lg-sys');
      }
      p.atk = _atk0;
      /* 破防：攻伐类削架势，控制类削得更狠 */
      if(e.hp>0){
        const _atkType = /^(nuke|nukeStun|vuln|nukeHeal|burn)$/.test(a.type);
        const _ctrlType = /^(percentStun|percentHeal|control)$/.test(a.type);
        poiseHit(Math.round(p.atk*(a.mult||1.2)*(_atkType?0.45:(_ctrlType?0.75:0))));
      }
      /* 疗伤/护盾类神通给专属尾音 */
      if(typeof SFX!=='undefined'){
        if(/heal|cleanse/.test(a.type)) SFX.play('heal');
        else if(a.type==='shield') SFX.play('shield');
        else SFX.play('hit');
      }
      await sleep(300);
      return true;
    };

    /* ---------- 拼命 ---------- */
    const burnGodhood = async (id)=>{
      const g = GODHOODS[id];
      if(typeof SFX!=='undefined') SFX.play('burn');
      UI.flash('player','cast');
      if(typeof FX!=='undefined'){ FX.shake(); FX.critFlash(); FX.splash('foe','#c03c2e'); }
      const dmg=Math.max(1,Math.round(p.atk*3.2*rnd(1.0,1.15)*shellMul(false)));
      e.hp=Math.max(0,e.hp-dmg);
      if(typeof SFX!=='undefined') SFX.play('crit');
      UI.floatFoe(`-${dmg}`,'#c03c2e');
      addLog(`你强行透支「${g.name}」，倾尽全力一击——<b>${dmg}</b> 点伤害！神格随即黯淡。`,'lg-bad');
      s.gh[id].sleep = 3;
      p.passiveGh = p.passiveGh.filter(x=>x!==id);
      p.skillIds = p.skillIds.filter(x=>x!==id);
      delete p.cooldowns[id];
      await sleep(300);
    };

    /* ---------- 神明援助（好感档位缩放 · 呼神次数制 · 敌血≤35%可合击×1.5） ---------- */
    const castAid = async (gkey, combo=false)=>{
      const gd=GODS[gkey], a=gd.aid;
      if(!gd) return;
      const lv=Game.aidLevelOf(gkey), factor=Game.aidFactor(gkey);
      if(lv<=0 || factor<=0){ UI.toast('交情尚浅，无法呼神'); return; }
      if(B.aidLeft<=0){ UI.toast('神明已应过此番呼唤，本场不再降临'); return; }
      B.aidLeft--; B.aidGod=gkey;
      if(combo) B.comboUsed=true;
      if(UI.showAidGod) UI.showAidGod(gkey);   /* 画质批2：支援神立绘降临 */
      if(typeof SFX!=='undefined') SFX.play('aid');
      UI.flash('player','cast');
      const lvName=FAVOR_LEVELS[lv].name;
      addLog(combo
        ? `你与「${gd.name}」心意相通——<b>神人合击·${a.name}</b>！（威力×1.5）`
        : `危难之际，你遥唤「${gd.name}」——${lvName}降临，<b>${a.name}</b>！`,'lg-sys');
      if(combo) UI.flash('foe','cast');
      await sleep(250);
      /* 神明出手基数：不随玩家攻击走低（保底=敌人体量12%），弱者呼神亦有神威 */
      const aidBase = Math.max(p.atk, Math.round(e.maxHp*0.12));
      const cm = combo?1.5:1;
      const scaleParam = (v)=> (typeof v==='number' ? v*factor*cm : v);
      const canStun = !a.stunAt || lv>=a.stunAt;
      /* 破式：控场类神明出手打断敌方蓄力，并反震真伤 */
      if((a.type==='control'||a.type==='percentStun'||a.type==='nukeStun') && e.charging && e.hp>0){
        e.charging=false;
        const ex=Math.round(e.maxHp*0.08);
        e.hp=Math.max(0,e.hp-ex);
        UI.floatFoe(`-${ex}`,'#7a5a8c');
        addLog(`神威如雷，<b>打断了「${e.name}」的蓄势</b>，反震 ${ex} 点真伤！`,'lg-good');
      }
      /* 神明出手特效：立绘降临之外，按神通类型补墨爆/震屏/暴闪 */
      if(typeof FX!=='undefined'){
        const _c={nuke:'#c03c2e',percent:'#7a5a8c',percentStun:'#7a5a8c',percentHeal:'#7a5a8c',heal:'#477a5a',shield:'#2e6f8e',healShield:'#477a5a',burn:'#d2571c',vuln:'#c9962f',control:'#2e6f9e',cleanse:'#477a5a',buff:'#c9962f',debuff:'#6b4a8c'}[a.type];
        if(_c) FX.splash(/^(heal|shield|healShield|cleanse|buff)$/.test(a.type)?'player':'foe',_c);
        if(/^(heal|healShield|percentHeal)$/.test(a.type)) FX.splash('player','#477a5a');
        if(/^(nuke|percent|percentStun|burn|control)$/.test(a.type)){ FX.shake(); UI.flash('foe','cast'); }
        if(/^(percent|percentStun|control)$/.test(a.type)) FX.critFlash();
      }
      switch(a.type){
        case 'nuke':{
          const dmg=Math.max(1,Math.round(aidBase*scaleParam(a.mult)*rnd(0.95,1.05)-e.def*0.45)*shellMul(false));
          e.hp=Math.max(0,e.hp-dmg); UI.floatFoe(`-${dmg}`,'#c03c2e');
          addLog(`${gd.name}远程压阵，造成 <b>${dmg}</b> 点伤害。`,'lg-good'); break;
        }
        case 'percent': case 'percentStun': case 'percentHeal':{
          const dmg=Math.round(e.maxHp*scaleParam(a.pct)*(1+p.trueDmg)*shellMul(true));
          e.hp=Math.max(0,e.hp-dmg);
          if(a.stun && canStun && !(e.traits&&e.traits.stunImmune)) e.stun=Math.max(e.stun,1);
          if(a.heal){ const h=Math.round(p.maxHp*scaleParam(a.heal)*(1+p.healShield)); p.hp=clamp(p.hp+h,0,p.maxHp); UI.floatPlayer(`+${h}`,'#477a5a'); }
          UI.floatFoe(`-${dmg}`,'#7a5a8c');
          addLog(`一笔勾销，造成 <b>${dmg}</b> 点真实伤害${a.stun&&canStun?'并震骇敌人':''}。`,'lg-good'); break;
        }
        case 'heal':{
          const hp=Math.round(p.maxHp*scaleParam(a.heal)*(1+p.healShield));
          p.hp=clamp(p.hp+hp,0,p.maxHp); UI.floatPlayer(`+${hp}`,'#477a5a');
          addLog(`灵气涌入神躯，回复 <b>${hp}</b> 点生命。`,'lg-good'); break;
        }
        case 'shield':{
          const sh=Math.round(p.maxHp*scaleParam(a.shield)*(1+p.healShield)); p.shield+=sh;
          UI.floatPlayer(`护盾+${sh}`,'#2e6f8e');
          addLog(`护身签押落下，获得 <b>${sh}</b> 点护盾。`,'lg-sys'); break;
        }
        case 'healShield':{
          const hp=Math.round(p.maxHp*scaleParam(a.heal)*(1+p.healShield)), sh=Math.round(p.maxHp*scaleParam(a.shield)*(1+p.healShield));
          p.hp=clamp(p.hp+hp,0,p.maxHp); p.shield+=sh;
          UI.floatPlayer(`+${hp}`,'#477a5a'); UI.floatPlayer(`护盾+${sh}`,'#2e6f8e');
          addLog(`圣光垂照，回复 <b>${hp}</b> 点生命并获得 <b>${sh}</b> 点护盾。`,'lg-good'); break;
        }
        case 'burn':{
          e.burn=(a.rounds||3)+p.burnRound; e.burnDmg=Math.round(aidBase*scaleParam(a.pct||a.burnPct)*(1+p.burnDot));
          addLog(`神焰焚身，「${e.name}」被点燃（每回合 ${e.burnDmg}，${e.burn} 回合）！`,'lg-good'); break;
        }
        case 'vuln':{
          const dmg=Math.max(1,Math.round(aidBase*scaleParam(a.mult)-e.def*0.45)*shellMul(false));
          e.hp=Math.max(0,e.hp-dmg); e.vulnTurns=a.vuln||2;
          UI.floatFoe(`-${dmg}`,'#c9962f');
          addLog(`一道破绽被点破，造成 ${dmg} 点伤害，敌承伤+50%。`,'lg-good'); break;
        }
        case 'control':{
          if(canStun && !(e.traits&&e.traits.stunImmune)){ e.stun=Math.max(e.stun,1); e.charging=false; }
          addLog(`${gd.name}一道法旨，敌人动弹不得。`,'lg-good'); break;
        }
        case 'cleanse':{
          e.burn=0;
          if(a.heal){ const h=Math.round(p.maxHp*scaleParam(a.heal)*(1+p.healShield)); p.hp=clamp(p.hp+h,0,p.maxHp); UI.floatPlayer(`+${h}`,'#477a5a'); }
          addLog(`清净法旨，邪祟退散。`,'lg-good'); break;
        }
        case 'buff':{
          p.atk += Math.round(p.atk*(a.atk||0));
          addLog(`${gd.name}赐你增益，攻击提升。`,'lg-good'); break;
        }
        case 'debuff':{
          e.atk = Math.max(1, Math.round(e.atk*(1+(a.atk||0))));
          e.def = Math.max(0, Math.round(e.def*(1+(a.def||0))));
          addLog(`${gd.name}的威压令敌人攻防下降。`,'lg-good'); break;
        }
      }
      /* 本体档专属效果 */
      if(a.extraAt && lv>=a.extraAt && a.extraDesc){
        addLog(`<b>${gd.name}本体临世</b>：${a.extraDesc}`,'lg-good');
      }
      await sleep(300);
    };

    /* ---------- 每回合行动请求 ---------- */
    /* 全自动托管：血线告急先治疗，敌方蓄力优先打断，守势用易伤/灼烧破，其余时间打输出 */
    const autoPick = ()=>{
      const usable = p.skillIds.filter(id=>{
        const a=GODHOODS[id].active;
        return (p.cooldowns[id]||0)<=0 && p.mp>=a.cost;
      });
      const pick = types=>usable.find(id=>types.includes(GODHOODS[id].active.type));
      const hpPct = p.hp/p.maxHp, it = e.intentNext;
      if(hpPct<0.45){ const s1=pick(['heal','nukeHeal','shield','cleanse']); if(s1) return {act:'cast',id:s1}; }
      if(it==='xu'){ const s2=pick(['control','nukeStun','percentStun']); if(s2) return {act:'cast',id:s2}; }
      if(it==='shou'){ const s3=pick(['vuln','burn','nuke','nukeStun']); if(s3) return {act:'cast',id:s3}; }
      const s4=pick(['nuke','nukeStun','percentStun','vuln','burn','control']);
      if(s4) return {act:'cast',id:s4};
      if(it==='qiang' && hpPct<0.5) return {act:'guard'};
      if(p.hp<p.maxHp*0.3 && B.aidLeft>0) return {act:'aid'};
      return {act:'attack'};
    };
    const requestAction = async ()=>{
      if(B.auto){ await sleep(300); return autoPick(); }
      const a = await UI.battleAct(B);
      if(a && a.act==='auto') return autoPick();
      return a;
    };

    /* ============ 开打 ============ */
    addLog(`你截住了「${e.name}」。${ctx.intro||''}`,'');
    UI.renderBattle(B);
    await sleep(350);
    /* 敌人登场：黑红杀气层盖住战场，演完揭幕（杂兵自动快切，Boss 点击迎战） */
    if(UI.showEnemyDebut) await UI.showEnemyDebut(e);
    await sleep(120);

    while(e.hp>0 && p.hp>0 && !B.fled){
      B.round++;
      /* 玩家每回合回蓝（含共鸣耗神减免） */
      p.mp = Math.min(p.maxMp, p.mp + Math.round(p.maxMp*0.15));
      /* 孟婆套装「回魂」：三件套每回合开始额外回复 10% 神力 */
      if(p.sets&&p.sets.mengpo>=3 && p.mp<p.maxMp){
        const mr=Math.round(p.maxMp*0.10);
        p.mp=Math.min(p.maxMp,p.mp+mr);
        addLog(`奈桥铃轻响，「忘川三味·回魂」——神力回复 ${mr} 点。`,'lg-sys');
      }
      /* 通用套装层：mpRegen（每回合开始回复 10% 神力） */
      if(setHook['mpRegen'] && p.mp<p.maxMp){
        const mr=Math.round(p.maxMp*0.10);
        p.mp=Math.min(p.maxMp,p.mp+mr);
        addLog(`套装灵光流转——神力回复 ${mr} 点。`,'lg-sys');
      }
      /* 冷却递减 */
      Object.keys(p.cooldowns).forEach(k=>{ if(p.cooldowns[k]>0) p.cooldowns[k]--; });

      /* 灼烧结算（敌方） */
      if(e.burn>0){
        const d=e.burnDmg; e.hp=Math.max(0,e.hp-d); e.burn--;
        addLog(`火毒发作，「${e.name}」损失 ${d} 点生命。`,'lg-bad');
        UI.floatFoe(`-${d}`,'#d2571c');
        await sleep(200);
        if(e.hp<=0) break;
      }
      if(e.vulnTurns>0) e.vulnTurns--;
      if(e.stun>0){ /* 震骇标记在敌人行动时处理 */ }

      /* 鬼差先制（第一回合） */
      if(B.round===1 && hasGuardsFirst){
        const dmg=Math.max(1,Math.round(p.atk*0.5*rnd(0.9,1.1)));
        e.hp=Math.max(0,e.hp-dmg);
        addLog(`鬼差自阴影中先制偷袭，造成 ${dmg} 点伤害！`,'lg-sys');
        UI.floatFoe(`-${dmg}`,'#5c5347');
        await sleep(250);
      }

      /* 玩家行动：每回合一次，由行动栏决定 */
      p._guard = 1;
      p.guard = false;
      UI.updateBattle(B);
      const act = await requestAction();
      if(!act || act.act==='flee'){ B.fled=true; break; }
      if(act.act==='guard'){
        p.guard = true;
        const mr = Math.round(p.maxMp*0.12);
        p.mp = Math.min(p.maxMp, p.mp+mr);
        addLog(`你收招立势、凝神守御——本回合承伤减六成，神力回复 ${mr} 点。`,'lg-sys');
        if(typeof SFX!=='undefined') SFX.play('shield');
        await sleep(220);
      }else if(act.act==='cast'){
        await castSkill(act.id);
      }else if(act.act==='burn'){
        await burnGodhood(act.id);
      }else if(act.act==='aid'){
        const m=UI.mission?UI.mission():null;
        await castAid(m?m.god:(B.aidGod||'yan_luo'), !!act.combo);
      }else{
        await playerStrike(1, null);
      }
      if(e.hp<=0) break;

      /* 敌方行动 */
      await enemyAct();
      /* 守势减伤 */
      /* (已在 enemyAct 内按意图处理；p._guard 用于关键时刻的额外减伤) */
      /* 神明护主：首次濒危（≤40%），工单神明自动挡下一击（好感≥相熟，每场一次） */
      if(!B.guardAidUsed && p.hp>0 && p.hp/p.maxHp<=0.4){
        B.guardAidUsed=true;
        let _gk=null;
        try{ const _gm=(typeof UI!=='undefined'&&UI.mission)?UI.mission():null; _gk=_gm?_gm.god:null; }catch(_){}
        if(_gk && Game.aidLevelOf(_gk)>=1){
          const sh=Math.round(p.maxHp*0.25);
          p.shield+=sh;
          if(UI.showAidGod) UI.showAidGod(_gk);
          addLog(`危急关头，「${GODS[_gk].name}」一道法旨落在你身前——<b>护主</b>，护盾 +${sh}！`,'lg-sys');
          UI.floatPlayer(`护盾+${sh}`,'#2e6f8e');
          await sleep(300);
        }
      }
      if(p.hp<=0){
        /* 免死被动：首次致命伤回血 */
        const sv = p.saves.find(x=>!x.used);
        if(sv){
          sv.used=true;
          const heal=Math.round(p.maxHp*(sv.heal||0.15));
          p.hp=heal;
          addLog(`—— 神格「${GODHOODS[sv.gh]?.name||'守护'}」灵光乍现，你从鬼门关前退回一步（回复 ${heal} 生命）——`,'lg-sys');
          UI.floatPlayer(`+${heal}`,'#477a5a');
          await sleep(300);
        }else{
          break;
        }
      }

      UI.updateBattle(B);
      await sleep(620);
    }

    /* ============ 结算 ============ */
    B.finished = true;
    if(B.fled){
      if(typeof SFX!=='undefined') SFX.play('flee');
      addLog('你祭出遁光，抽身而退。工单……只能听天由命了。','lg-bad');
      UI.updateBattle(B); await sleep(400);
      s.hp = p.hp; Game.save();
      return 'flee';
    }
    if(e.hp<=0){
      if(typeof SFX!=='undefined') SFX.play('win');
      addLog(`「${e.name}」溃散成一地${e.deathFx}。`,'lg-good');
      UI.killFoe();
      UI.updateBattle(B); await sleep(500);
      s.hp = p.hp; Game.save();
      return 'win';
    }
    /* 玩家倒下 */
    B.playerDown = true;
    p.hp = 0;
    if(typeof SFX!=='undefined') SFX.play('dead');
    addLog('你的神躯重重坠地，眼前一黑……','lg-bad');
    UI.updateBattle(B); await sleep(600);
    s.hp = 0; Game.save();
    return 'dead';
  },
};
