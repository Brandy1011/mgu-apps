'use strict';

// All assets are embedded because the BMW source builder copies JavaScript,
// but does not expose arbitrary top-level HTML files to the installed OAP app.
// The page is a gamepad (works upright and sideways) plus a Games panel to add and
// delete games. Plain ES5 in the browser: older phones and in-car browsers work too.
const {platforms, extensions, byId} = require('./core_registry');
const {padKeys, padAxes} = require('./gamepad_map');
const CM = require('./covers_match');
const coverCode = ['coverStem', 'coverFileName', 'coverKey', 'coverTags', 'coverBest', 'coverUrl', 'coverIndexUrl', 'coverIndex']
    .map(n => 'var ' + n + '=' + CM[n].toString() + ';').join('\n') + '\nvar COVER_REPOS=' + JSON.stringify(CM.COVER_REPOS) + ';';
const romTypes = Object.keys(extensions);
const names = romTypes.reduce((out, id) => Object.assign(out, {[id]: byId[id].short}), {});
// Extension -> consoles (.chd and .iso fit several: the phone asks which one).
const suffix = romTypes.reduce((out, id) => {
    extensions[id].forEach(ext => { (out[ext.slice(1)] = out[ext.slice(1)] || []).push(id); });
    return out;
}, {});
const biosNames = platforms.filter(p => p.bios).map(p => Object.keys(p.bios.files)).reduce((a, b) => a.concat(b), []);
const biosHint = platforms.filter(p => p.bios).map(p => p.short + ': ' + Object.keys(p.bios.files).join(', ') +
    (p.bios.required.length ? '' : ' (optional)')).join(' / ');
const buttons = platforms.reduce((out, p) => Object.assign(out, {[p.id]: p.buttons}), {});
const analog = platforms.filter(p => p.analog).map(p => p.id);
const hexButtons = byId.chip8.buttons.map(key => '<button class="key hex" data-key="' + key + '">' +
    key[1].toUpperCase() + '</button>').join('');

const HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no,viewport-fit=cover">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="theme-color" content="#07090d">
<title>GameStation Controller</title>
<style>
:root{color-scheme:dark;--bg:#07090d;--panel:#11151c;--edge:#262d38;--text:#eef3fa;--dim:#8d99aa;--p:#5ab8ff;--ok:#6fe0a6;--warn:#ffc261;--bad:#ff6b6b;--key:#1a212c;--keyd:#2c3a4f}
body.p2{--p:#ff6f9a}
*{box-sizing:border-box;-webkit-tap-highlight-color:transparent}
html,body{height:100%}
body{margin:0;background:var(--bg);color:var(--text);font:15px/1.35 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;overscroll-behavior:none;touch-action:none;-webkit-user-select:none;user-select:none;display:flex;flex-direction:column;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
header{display:flex;align-items:center;gap:10px;padding:10px 14px;border-bottom:1px solid var(--edge)}
.badge{font-weight:800;letter-spacing:.08em;background:var(--p);color:#05070a;border-radius:8px;padding:3px 9px;font-size:13px}
#now{flex:1;min-width:0;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;color:var(--dim);font-size:13px}
#now b{color:var(--text);font-weight:600}
#status{font-size:12px;font-weight:700;letter-spacing:.06em;color:var(--warn);white-space:nowrap}
#status.good{color:var(--ok)}#status.bad{color:var(--bad)}
#pad-ctl{font-size:18px;color:var(--ok)}
.hbtn{background:none;border:1px solid var(--edge);color:var(--text);border-radius:999px;padding:7px 13px;font:inherit;font-size:13px;font-weight:600}
.hbtn.on{border-color:var(--ok);color:var(--ok)}
#pad{flex:1;display:grid;grid-template-columns:1fr auto 1fr;grid-template-rows:auto 1fr auto;align-items:center;justify-items:center;padding:10px 12px 14px;gap:8px;min-height:0}
.shoulder{grid-row:1;width:100%;max-width:200px;height:46px;border-radius:12px 12px 22px 22px}
#left-shoulders,#right-shoulders{display:flex;align-items:center;gap:6px;grid-row:1;width:100%}
#left-shoulders{grid-column:1}#right-shoulders{grid-column:-2;justify-content:flex-end}
#dpad{grid-column:1;grid-row:2;position:relative;width:min(44vw,210px);height:min(44vw,210px);touch-action:none}
#dpad .arm{position:absolute;background:var(--key);border:1px solid #344055}
#dpad .h{left:0;right:0;top:33.3%;height:33.4%;border-radius:14px}#dpad .v{top:0;bottom:0;left:33.3%;width:33.4%;border-radius:14px}
#dpad .hub{position:absolute;left:33.3%;top:33.3%;width:33.4%;height:33.4%;background:var(--key)}
#dpad .glow{position:absolute;width:33.4%;height:33.4%;border-radius:12px;background:var(--p);opacity:0;transition:opacity .05s}
#dpad .glow.on{opacity:.55}
#g-up{left:33.3%;top:0}#g-down{left:33.3%;bottom:0}#g-left{left:0;top:33.3%}#g-right{right:0;top:33.3%}
#dpad .tri{position:absolute;color:#7f8ca0;font-size:18px;width:33.4%;height:33.4%;display:flex;align-items:center;justify-content:center;pointer-events:none}
#mid{grid-column:2;grid-row:2;display:flex;flex-direction:column;gap:12px;align-items:center}
#secondpad{display:grid;grid-template-columns:repeat(2,1fr);gap:4px}
#secondpad button{border-radius:7px;min-width:35px;min-height:32px}
@media (orientation:portrait){#secondpad{grid-template-columns:repeat(4,1fr)}}
.small{min-width:84px;height:38px;border-radius:19px;font-size:12px;letter-spacing:.08em}
#actions{grid-column:3;grid-row:2;position:relative;width:min(44vw,210px);height:min(44vw,210px)}
.face{position:absolute;width:36%;height:36%;border-radius:50%;font-size:21px}
#a{right:0;top:32%}#b{left:32%;bottom:0}#x{left:32%;top:0}#y{left:0;top:32%}
.playstation #a{left:32%;right:auto;top:auto;bottom:0}.playstation #b{left:auto;right:0;top:32%;bottom:auto}
#cbtn{left:0;top:32%}
#a,#b,#cbtn{background:#3a2440;border-color:#7c4a86}
.key{background:var(--key);border:1px solid #344055;color:var(--text);font-weight:800;font-family:inherit;touch-action:none;display:flex;align-items:center;justify-content:center}
.key.down{background:var(--p);border-color:var(--p);color:#05070a;transform:scale(.96)}
#hint{grid-column:1/4;grid-row:3;color:var(--dim);font-size:12px;text-align:center}
#games{position:fixed;top:0;left:0;right:0;bottom:0;background:var(--bg);display:none;flex-direction:column;touch-action:pan-y;-webkit-user-select:text;user-select:text;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
#games.open{display:flex}
#games header{justify-content:space-between}
#games h2{font-size:17px;margin:0}
#list{flex:1;overflow-y:auto;padding:6px 14px 20px;-webkit-overflow-scrolling:touch}
.sec{margin:16px 0 6px;color:var(--dim);font-size:12px;font-weight:700;letter-spacing:.1em}
.row{display:flex;align-items:center;gap:10px;padding:11px 12px;background:var(--panel);border:1px solid var(--edge);border-radius:12px;margin-bottom:7px}
.row .t{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.row .m{color:var(--dim);font-size:12px}
.del{background:none;border:1px solid #6b2b2b;color:var(--bad);border-radius:9px;padding:6px 11px;font:inherit;font-size:13px}
.cov{background:none;border:1px solid var(--edge);color:var(--text);border-radius:9px;padding:6px 11px;font:inherit;font-size:13px}
.empty{color:var(--dim);font-size:13px;padding:4px 2px}
form{background:var(--panel);border:1px solid var(--edge);border-radius:14px;padding:14px;margin-top:10px}
input[type=file]{width:100%;color:var(--text);margin:8px 0}
.go{background:var(--p);color:#05070a;border:0;border-radius:10px;padding:11px 16px;font:inherit;font-weight:700;width:100%}
#result,#biosresult{margin:10px 0 0;font-size:13px;color:var(--dim)}
select{width:100%;margin:0 0 8px;padding:8px;background:var(--key);color:var(--text);border:1px solid var(--edge);border-radius:9px;font:inherit}
#bioslist div{margin:6px 0;font-size:13px}#bioslist .ok{color:var(--ok)}#bioslist .no{color:var(--warn)}
@media (orientation:portrait){#pad{grid-template-columns:1fr 1fr;grid-template-rows:auto 1fr auto auto}#lbtn{grid-column:1}#rbtn{grid-column:2}#dpad{grid-column:1;grid-row:2}#actions{grid-column:2;grid-row:2}#mid{grid-column:1/3;grid-row:3;flex-direction:row}#hint{grid-column:1/3;grid-row:4}}
@media (orientation:landscape) and (max-height:430px){header{padding:6px 12px}#pad{padding:4px 10px 8px}.shoulder{height:38px}#dpad,#actions{width:min(40vh,200px);height:min(40vh,200px)}#hint{display:none}}
[hidden]{display:none!important}
#hexpad{grid-column:1/-1;grid-row:1/4;align-self:center;justify-self:center;display:grid;grid-template-columns:repeat(4,1fr);gap:8px}
.hex{position:static;width:clamp(38px,12vw,70px);height:clamp(38px,12vw,70px);border-radius:12px;touch-action:none}
#diag-log{width:100%;min-height:130px;color:var(--text);background:var(--panel);margin-top:10px}
</style></head><body>
<header><span class="badge">P<span id="player">1</span></span><span id="now">GameStation</span><span id="pad-ctl" hidden>&#127918;</span><span id="status">CONNECTING</span><button class="hbtn" id="sound">Sound off</button><button class="hbtn" id="pause" hidden>Pause</button><button class="hbtn" id="gameMenu" hidden>Game Menu</button><button class="hbtn" id="open">Games</button></header>
<main id="pad">
<div id="left-shoulders"><button class="key shoulder" id="lbtn" data-key="l">L</button><button class="key shoulder" data-key="l2">L2</button></div>
<div id="right-shoulders"><button class="key shoulder" data-key="r2">R2</button><button class="key shoulder" id="rbtn" data-key="r">R</button></div>
<div id="dpad"><div class="arm h"></div><div class="arm v"></div><div class="hub"></div>
<div class="glow" id="g-up"></div><div class="glow" id="g-down"></div><div class="glow" id="g-left"></div><div class="glow" id="g-right"></div>
<div class="tri" style="left:33.3%;top:0">&#9650;</div><div class="tri" style="left:33.3%;bottom:0">&#9660;</div><div class="tri" style="left:0;top:33.3%">&#9664;</div><div class="tri" style="right:0;top:33.3%">&#9654;</div></div>
<div id="mid"><div id="secondpad" aria-label="Second D-pad" hidden>
<button class="key" data-key="rUp" aria-label="Second pad up">↑</button>
<button class="key" data-key="rDown" aria-label="Second pad down">↓</button>
<button class="key" data-key="rLeft" aria-label="Second pad left">←</button>
<button class="key" data-key="rRight" aria-label="Second pad right">→</button></div><button class="key small" data-key="select">SELECT</button><button class="key small" data-key="start">START</button></div>
<div id="actions"><button class="key face" id="x" data-key="x">X</button><button class="key face" id="y" data-key="y">Y</button><button class="key face" id="cbtn" data-key="c">C</button><button class="key face" id="a" data-key="a">A</button><button class="key face" id="b" data-key="b">B</button></div>
<div id="hexpad" hidden>${hexButtons}</div>
<p id="hint">Join the car's Wi-Fi and keep this page open. Slide your thumb on the cross for diagonals. An Xbox or PlayStation controller paired with this phone works too: press any of its buttons once. Tap Sound to hear the game on this phone, or on the car's speakers while the phone is connected by Bluetooth or CarPlay (iPhone: ring/silent switch on ring).</p>
</main>
<section id="games"><header><h2>Games on the car</h2><button class="hbtn" id="close">Back to pad</button></header>
<div id="list"><div class="empty">Loading&hellip;</div>
<form id="upload"><b>Add a game you own</b><input type="file" id="rom" accept="${Object.keys(suffix).map(ext => '.' + ext).join(',')}" required>
<select id="kind" hidden aria-label="Console"></select>
<button class="go" type="submit">Upload to the car</button><p id="result">${romTypes.map(id => names[id] + ' (' + extensions[id].join(', ') + ')').join(' / ')}. Max 8 MiB / GBA 32 MiB / Neo Geo 256 MiB / DS 512 MiB / CD images 800 MiB.</p></form>
<form id="biosform"><b>BIOS files</b><div id="bioslist" class="m"></div><input type="file" id="biosfile" accept="${biosNames.map(n => '.' + n.split('.').pop()).filter((e, i, a) => a.indexOf(e) === i).join(',')}" required>
<button class="go" type="submit">Upload BIOS file</button><p id="biosresult">Use the file names shown (any letter case). ${biosHint}.</p></form></div>
<div><button class="hbtn" id="refresh">Refresh games</button>
<button class="hbtn" id="covers">Get covers</button><input type="file" id="coverfile" accept="image/*" hidden>
<button class="hbtn" id="log">Show diagnostic log</button>
<a class="hbtn" id="export" hidden>Download log</a></div>
<textarea id="diag-log" readonly hidden aria-label="Diagnostic log, select text to copy"></textarea></section>
<script>
(function(){'use strict';
var q=new URLSearchParams(location.search),token=q.get('t')||'',player=q.get('p')==='2'?2:1,keys={},ws=null,timer=null,state={},buzz=!!navigator.vibrate;
var $=function(id){return document.getElementById(id)};
var pad={keys:{},id:'',home:false};
$('player').textContent=String(player);if(player===2)document.body.className='p2';
var NAMES=${JSON.stringify(names)},EXT=${JSON.stringify(suffix)},BUTTONS=${JSON.stringify(buttons)};
function api(path){return path+(path.indexOf('?')<0?'?':'&')+'t='+encodeURIComponent(token)}
function send(obj){if(ws&&ws.readyState===1)ws.send(JSON.stringify(obj))}
function sendKeys(){var all={},k,m;for(k in keys)if(keys[k])all[k]=true;for(k in pad.keys)all[k]=true;m={type:'buttons',keys:Object.keys(all)};if(pad.axes)m.axes=pad.axes;send(m)}
function setKey(k,v){if(!!keys[k]===v)return;keys[k]=v;if(v&&buzz)navigator.vibrate(8);sendKeys()}
function release(){keys={};Array.prototype.forEach.call(document.querySelectorAll('.down,.glow.on'),function(el){el.classList.remove('down');el.classList.remove('on')});sendKeys()}
// Game sound: 24 kHz stereo PCM blocks from the car, played on a short timeline (about 0.1 s behind).
var snd={ctx:null,on:false,next:0};
function soundUi(){var b=$('sound');b.hidden=state.sound===false&&!snd.on;b.textContent=snd.on?'Sound on':'Sound off';b.className=snd.on?'hbtn on':'hbtn'}
function playPcm(data){if(!snd.on||!snd.ctx||data.byteLength<4)return;var c=snd.ctx,pcm=new Int16Array(data),n=pcm.length>>1,i;
 var buf=c.createBuffer(2,n,24000),l=buf.getChannelData(0),r=buf.getChannelData(1);
 for(i=0;i<n;i++){l[i]=pcm[2*i]/32768;r[i]=pcm[2*i+1]/32768}
 var t=c.currentTime;if(snd.next<t+0.02)snd.next=t+0.1;else if(snd.next>t+0.45)return;
 var s=c.createBufferSource();s.buffer=buf;s.connect(c.destination);s.start(snd.next);snd.next+=n/24000}
$('sound').addEventListener('click',function(){
 if(!snd.on){var C=window.AudioContext||window.webkitAudioContext;if(!C){alert('This browser cannot play the game sound.');return}
  try{if(!snd.ctx)snd.ctx=new C();if(snd.ctx.resume)snd.ctx.resume();
   var u=snd.ctx.createBufferSource();u.buffer=snd.ctx.createBuffer(1,1,22050);u.connect(snd.ctx.destination);u.start(0)}catch(e){alert('Sound: '+e.message);return}
  snd.on=true;snd.next=0}else snd.on=false;
 send({type:'sound',on:snd.on});soundUi()});
document.addEventListener('visibilitychange',function(){if(!document.hidden&&snd.ctx&&snd.ctx.resume)snd.ctx.resume()});
function show(){var s=$('status'),p=$('pause'),n=$('now');soundUi();
 if(!ws||ws.readyState!==1){s.textContent='OFFLINE';s.className='bad';p.hidden=true;return}
 if(state.blocked){s.textContent=state.lock==='nosignal'?'NO SPEED SIGNAL':'CAR MOVING';s.className='bad'}else if(state.paused){s.textContent='PAUSED';s.className=''}else{s.textContent=state.moving?'PASSENGER PLAY':'CONNECTED';s.className='good'}
 n.innerHTML='';if(state.title){var b=document.createElement('b');b.textContent=state.title;n.appendChild(b)}else n.textContent='Pick a game on the BMW screen';
 var allowed=BUTTONS[state.kind]||[],play=player===1?state.controllerMode!=='idrive'&&state.controllerMode!=='hybrid':
  state.players===2&&(state.controllerMode==='phones'||state.controllerMode==='hybrid');
 var enabled=!!state.title&&play&&!state.blocked&&!state.paused;
 Array.prototype.forEach.call(document.querySelectorAll('[data-key]'),function(el){
  var key=el.getAttribute('data-key');el.hidden=!play||allowed.indexOf(key)<0;el.disabled=!enabled;
  var sega=state.kind==='sms'||state.kind==='gg',pce=state.kind==='pce'||state.kind==='sgx'||state.kind==='pcecd';
  if(key==='a'||key==='b')el.textContent=state.kind==='a26'||(state.kind==='a5200'||state.kind==='a800')&&key==='a'?'FIRE':
    sega?(key==='a'?'1':'2'):pce?(key==='a'?'I':'II'):
    state.kind==='a78'?(key==='a'?'2':'1'):state.kind==='vectrex'?(key==='a'?'1':'2'):key.toUpperCase();
  if(key==='start')el.textContent=state.kind==='sms'||state.kind==='a78'||state.kind==='lynx'?'PAUSE':
    state.kind==='a26'?'RESET':pce?'RUN':state.kind==='ngp'?'OPTION':state.kind==='coleco'?'*':'START';
  if(key==='select')el.textContent=state.kind==='neogeo'||state.kind==='neocd'?'COIN':state.kind==='coleco'?'#':'SELECT';
  if(key==='x')el.textContent=state.kind==='a78'?'RESET':state.kind==='neogeo'||state.kind==='neocd'?'D':
    state.kind==='vectrex'?'3':state.kind==='coleco'?'2':'X';
  if(key==='y')el.textContent=state.kind==='vectrex'?'4':state.kind==='coleco'?'1':'Y';
  if(key==='l'||key==='r')el.textContent=state.kind==='lynx'?(key==='l'?'OPT 1':'OPT 2'):state.kind==='coleco'?(key==='l'?'3':'4'):
    state.kind==='pokemini'?'SHAKE':state.kind==='a800'?'OPTION':key.toUpperCase();
  if(state.kind==='ps1'){
   var labels={a:'✕',b:'○',x:'△',y:'□',l:'L1',r:'R1'};
   if(labels[key])el.textContent=labels[key]
  }
  if(key==='l2')el.textContent=state.kind==='n64'?'Z':'L2';
  var second={rUp:'↑',rDown:'↓',rLeft:'←',rRight:'→'};if(second[key])el.textContent=(state.kind==='n64'?'C':'')+second[key];
  });
 $('pad').classList.toggle('playstation',state.kind==='ps1');
 $('secondpad').hidden=!play||allowed.indexOf('rUp')<0;
 $('dpad').hidden=!play||allowed.indexOf('up')<0;$('hexpad').hidden=!play||state.kind!=='chip8';
 $('actions').hidden=!play||allowed.indexOf('a')<0;
 $('mid').hidden=!play||allowed.indexOf('start')<0&&allowed.indexOf('select')<0;
 $('gameMenu').hidden=!state.title||!play||!state.gameMenu;
 p.hidden=!state.title||!play;p.textContent=state.paused?'Resume':'Pause'}
function connect(){ws=new WebSocket('ws://'+location.host+'/?t='+encodeURIComponent(token)+'&p='+player);ws.binaryType='arraybuffer';
 ws.onopen=function(){release();clearInterval(timer);timer=setInterval(sendKeys,400);if(snd.on)send({type:'sound',on:true});show()};
 ws.onmessage=function(e){if(typeof e.data!=='string'){playPcm(e.data);return}try{var m=JSON.parse(e.data);if(m.type==='state'){if(state.kind!==m.kind||state.title!==m.title||m.paused||m.blocked||state.controllerMode!==m.controllerMode)release();state=m;show()}}catch(_){}};
 ws.onclose=function(){clearInterval(timer);release();show();setTimeout(connect,1500)};
 ws.onerror=function(){};}
// Buttons: each follows its own finger (several at once).
Array.prototype.forEach.call(document.querySelectorAll('[data-key]'),function(b){var k=b.getAttribute('data-key');
 function on(e){e.preventDefault();try{b.setPointerCapture(e.pointerId)}catch(_){}b.classList.add('down');setKey(k,true)}
 function off(){b.classList.remove('down');setKey(k,false)}
 b.addEventListener('pointerdown',on);b.addEventListener('pointerup',off);b.addEventListener('pointercancel',off);b.addEventListener('lostpointercapture',off);
 b.addEventListener('contextmenu',function(e){e.preventDefault()})});
// D-pad: one touch area, direction from the thumb's position (8 ways, small dead zone).
(function(){var pad=$('dpad'),id=null,dirs=['up','down','left','right'];
 function apply(set){dirs.forEach(function(d){var v=set.indexOf(d)>=0;$('g-'+d).classList.toggle('on',v);setKey(d,v)})}
 function at(e){if(state.paused||state.blocked)return [];var r=pad.getBoundingClientRect(),x=(e.clientX-r.left)/r.width-.5,y=(e.clientY-r.top)/r.height-.5,s=[];
  if(Math.sqrt(x*x+y*y)<.1)return s;var a=Math.atan2(y,x)*180/Math.PI;
  if(a>-157.5&&a<-22.5)s.push('up');if(a>22.5&&a<157.5)s.push('down');if(a>112.5||a<-112.5)s.push('left');if(a>-67.5&&a<67.5)s.push('right');return s}
 pad.addEventListener('pointerdown',function(e){e.preventDefault();id=e.pointerId;try{pad.setPointerCapture(id)}catch(_){}apply(at(e))});
 pad.addEventListener('pointermove',function(e){if(e.pointerId===id)apply(at(e))});
 function end(e){if(e.pointerId===id){id=null;apply([])}}
 pad.addEventListener('pointerup',end);pad.addEventListener('pointercancel',end);pad.addEventListener('lostpointercapture',end)})();
window.addEventListener('blur',release);document.addEventListener('visibilitychange',function(){if(document.hidden)release()});
$('gameMenu').addEventListener('click',function(){send({type:'gameMenu'})});
$('pause').addEventListener('click',function(){send({type:state.paused?'resume':'pause'})});
// Games panel: list, delete, upload.
function size(n){return n>=1048576?(n/1048576).toFixed(1)+' MB':Math.max(1,Math.round(n/1024))+' KB'}
function load(){fetch(api('/roms')).then(function(r){if(!r.ok)throw Error('HTTP '+r.status);return r.json()}).then(render).catch(function(e){
 var l=$('list'),f=$('upload'),bf=$('biosform');l.innerHTML='';var d=document.createElement('div');d.className='empty';d.textContent='Cannot load the list: '+e.message;l.appendChild(d);l.appendChild(f);l.appendChild(bf)})}
function renderBios(bios){var b=$('bioslist');b.innerHTML='';Object.keys(bios||{}).forEach(function(kind){var s=bios[kind],d=document.createElement('div');
 d.className=s.ready?'ok':'no';d.textContent=(NAMES[kind]||kind)+': '+s.files.map(function(f){return f.name+(f.present?' \u2713':f.required?' missing':' (optional)')}).join(', ');b.appendChild(d)})}
function render(data){var l=$('list'),f=$('upload'),bf=$('biosform');l.innerHTML='';renderBios(data.bios);
 Object.keys(NAMES).forEach(function(kind){var games=(data.games||{})[kind]||[],h=document.createElement('div');h.className='sec';h.textContent=NAMES[kind]+' \\u00b7 '+games.length;l.appendChild(h);
  if(!games.length){var e=document.createElement('div');e.className='empty';e.textContent='No games yet.';l.appendChild(e)}
  games.forEach(function(g){var r=document.createElement('div');r.className='row';var t=document.createElement('div');t.className='t';t.textContent=g.title;
   var m=document.createElement('div');m.className='m';m.textContent=size(g.size)+(g.saved?' \\u00b7 save':'');t.appendChild(m);
   var d=document.createElement('button');d.className='del';d.textContent='Delete';d.onclick=function(){
    if(!confirm('Delete '+g.title+' from the car?'))return;
    fetch(api('/delete?platform='+kind+'&name='+encodeURIComponent(g.name)),{method:'POST'}).then(function(r){return r.text().then(function(t){if(!r.ok)throw Error(t)})}).then(load).catch(function(e){alert(e.message)})};
   var c=document.createElement('button');c.className='cov';c.textContent='Cover';c.onclick=function(){pickCover(kind,g.name)};
   r.appendChild(t);r.appendChild(c);r.appendChild(d);l.appendChild(r)})});
 l.appendChild(f);l.appendChild(bf)}
function upload(file,kind,replace){var res=$('result');res.textContent='Uploading\\u2026';
 return fetch(api('/rom?platform='+kind+'&name='+encodeURIComponent(file.name)+(replace?'&replace=1':'')),{method:'POST',body:file}).then(function(r){return r.text().then(function(t){
  if(r.status===409&&!replace&&t.indexOf('already exists')>=0){if(confirm('A game with this name is already on the car. Replace it?'))return upload(file,kind,true);res.textContent='Not uploaded.';return}
  if(!r.ok)throw Error(t);res.textContent=t;load()})}).catch(function(e){res.textContent=e.message})}
function kindsOf(file){return file?EXT[(file.name.split('.').pop()||'').toLowerCase()]||[]:[]}
$('rom').addEventListener('change',function(){var kinds=kindsOf($('rom').files[0]),s=$('kind');s.innerHTML='';
 if(kinds.length>1){var o=document.createElement('option');o.value='';o.textContent='Which console is this disc for?';s.appendChild(o);
  kinds.forEach(function(k){var o=document.createElement('option');o.value=k;o.textContent=NAMES[k];s.appendChild(o)})}
 s.hidden=kinds.length<2});
$('upload').addEventListener('submit',function(e){e.preventDefault();var file=$('rom').files[0];if(!file)return;
 var kinds=kindsOf(file),kind=kinds.length>1?$('kind').value:kinds[0];
 if(!kinds.length){$('result').textContent='Unsupported file type .'+(file.name.split('.').pop()||'');return}
 if(!kind){$('result').textContent='Pick the console this disc image is for.';return}upload(file,kind,false)});
$('biosform').addEventListener('submit',function(e){e.preventDefault();var file=$('biosfile').files[0],res=$('biosresult');if(!file)return;
 res.textContent='Uploading\u2026';fetch(api('/bios?name='+encodeURIComponent(file.name)),{method:'POST',body:file}).then(function(r){return r.text().then(function(t){
  if(!r.ok)throw Error(t);res.textContent=t;load()})}).catch(function(e){res.textContent=e.message})});
$('open').addEventListener('click',function(){release();$('games').className='open';load()});
$('close').addEventListener('click',function(){$('games').className=''});
$('refresh').addEventListener('click',load);
// Box art: libretro-thumbnails via this phone's own internet, made a PNG of at most 512 px here.
${coverCode}
function toPng(blob){return new Promise(function(ok,no){var img=new Image(),u=URL.createObjectURL(blob);
 img.onload=function(){var s=Math.min(1,512/Math.max(img.width,img.height)),c=document.createElement('canvas');
  c.width=Math.max(1,Math.round(img.width*s));c.height=Math.max(1,Math.round(img.height*s));
  c.getContext('2d').drawImage(img,0,0,c.width,c.height);URL.revokeObjectURL(u);
  c.toBlob(function(b){b?ok(b):no(Error('Cannot convert the picture'))},'image/png')};
 img.onerror=function(){URL.revokeObjectURL(u);no(Error('Not a picture'))};img.src=u})}
function sendCover(kind,name,blob){return toPng(blob).then(function(png){
 return fetch(api('/cover?platform='+kind+'&name='+encodeURIComponent(name)),{method:'POST',body:png})}).then(function(r){
 return r.text().then(function(t){if(!r.ok)throw Error(t);return t})})}
var coverIndexes={};
function coverFor(g){var i=0;
 function next(){if(i>=g.repos.length)return Promise.resolve(null);var repo=g.repos[i++];
  return fetch(coverUrl(repo,coverStem(g.name))).then(function(r){if(r.ok)return r.blob();
   var idx=coverIndexes[repo]||(coverIndexes[repo]=fetch(coverIndexUrl(repo)).then(function(x){if(!x.ok)throw Error('GitHub '+x.status);return x.json()}).then(coverIndex));
   return idx.then(function(names){var t=coverBest(names,g.name);if(!t)return null;return fetch(coverUrl(repo,t)).then(function(x){return x.ok?x.blob():null})})
  }).then(function(b){return b||next()})}
 return next()}
$('covers').addEventListener('click',function(){var res=$('result'),done=0,found=0;
 fetch(api('/covers')).then(function(r){if(!r.ok)throw Error('HTTP '+r.status);return r.json()}).then(function(d){
  var list=d.missing||[];if(!list.length){res.textContent='Every game has a cover.';return}
  return list.reduce(function(p,g){return p.then(function(){res.textContent='Covers: '+done+' of '+list.length+' checked, '+found+' added\u2026';
   return coverFor(g).then(function(b){done++;if(b)return sendCover(g.kind,g.name,b).then(function(){found++})}).catch(function(){done++})})},Promise.resolve())
  .then(function(){res.textContent='Covers: '+found+' of '+list.length+' added'+(found<list.length?'. Tap Cover on a game to pick your own picture.':'.')})
 }).catch(function(e){res.textContent='Covers: '+e.message})});
var coverTarget=null;
function pickCover(kind,name){coverTarget={kind:kind,name:name};$('coverfile').value='';$('coverfile').click()}
$('coverfile').addEventListener('change',function(){var f=$('coverfile').files[0],t=coverTarget;if(!f||!t)return;
 $('result').textContent='Sending cover\u2026';
 sendCover(t.kind,t.name,f).then(function(m){$('result').textContent=m}).catch(function(e){$('result').textContent=e.message})});
$('log').addEventListener('click',function(){
 fetch(api('/diagnostics')).then(function(r){if(!r.ok)throw Error('HTTP '+r.status);return r.text()}).then(function(t){
  $('diag-log').value=t;$('diag-log').hidden=false;$('export').href=api('/diagnostics?download=1');$('export').hidden=false;
 }).catch(function(e){$('diag-log').value=e.message;$('diag-log').hidden=false})
});
// Bluetooth/USB controller paired with this phone: the browser's Gamepad API (shown after a first button press).
var padKeys=${padKeys.toString()},padAxes=${padAxes.toString()},ANALOG=${JSON.stringify(analog)};
function pollPad(){var list=[],g=null,i,next={},id='',k,changed=false;
 try{list=navigator.getGamepads?navigator.getGamepads():[]}catch(_){list=[]}
 for(i=0;i<list.length;i++)if(list[i]&&list[i].connected){g=list[i];break}
 if(g){id=g.id;var allowed=BUTTONS[state.kind]||[],all=padKeys(state.kind,g.buttons,g.axes);
  for(k in all)if(allowed.indexOf(k)>=0)next[k]=true;
  var ax=ANALOG.indexOf(state.kind)>=0?padAxes(g.axes):null;if(String(ax)!==String(pad.axes)){pad.axes=ax;changed=true}
  var home=!!g.buttons[16]&&g.buttons[16].pressed;if(home&&!pad.home)send({type:'gameMenu'});pad.home=home}
 if(state.paused||state.blocked||$('games').className==='open'){next={};if(pad.axes){pad.axes=null;changed=true}}
 for(k in next)if(!pad.keys[k])changed=true;for(k in pad.keys)if(!next[k])changed=true;
 pad.keys=next;if(changed){if(buzz&&Object.keys(next).length)navigator.vibrate(4);sendKeys()}
 if(id!==pad.id){pad.id=id;var c=$('pad-ctl');c.hidden=!id;c.title=id;if(id)$('hint').textContent='Controller: '+id+'. Keep this page open with the screen on.'}
 if(window.requestAnimationFrame&&!document.hidden)requestAnimationFrame(pollPad);else setTimeout(pollPad,50)}
window.addEventListener('gamepadconnected',function(){pad.id='';});
show();connect();pollPad();
})();
</script></body></html>`;

module.exports = HTML;
