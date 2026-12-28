// What only a real desktop can show about working by name: facts and numbers for the review, from
// Safari and, when they can be fetched, from Electron, Chrome and Chromium. For the throwaway macOS guest.
// usage: hands-probe.mjs <helper> [safari] [electron] [chrome] [chromium]
// Exit 1 = the helper did something it must not. Lines marked "note" are facts, not failures. An app
// that cannot be downloaded is no failure either: the last line, and the file in SUMMARY, name it.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeHttp from "node:http";
import * as NodeOS from "node:os";
import * as NodeReadline from "node:readline";
import * as NodePath from "node:path";
import { NotDownloaded, downloader } from "./download.mjs";
import { overOf, readLines, startHelper as startProbeHelper } from "./probe-helper.mjs";

const sh = (file, ...args) =>
  NodeChildProcess.execFileSync(file, args, {
    stdio: ["ignore", "pipe", "inherit"],
    maxBuffer: 1e8,
  }).toString();
// Never on a Mac someone works at: this opens apps and types.
if (sh("/usr/sbin/sysctl", "-n", "kern.hv_vmm_present").trim() !== "1") {
  console.error("This runs only in a virtual machine.");
  process.exit(3);
}

const [helperPath, ...only] = process.argv.slice(2);
const wanted = (part) => only.length === 0 || only.includes(part);
// Without the link that leads there: files behind links are not opened.
const work = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "probe-")));
const facts = NodePath.join(work, "facts");
sh("/usr/bin/swiftc", "-O", NodePath.join(import.meta.dirname, "hands-probe.swift"), "-o", facts);
const ask = (...args) => JSON.parse(sh(facts, ...args.map(String)));

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function until(test, ms = 5_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(25))
    if (await test()) return true;
  return false;
}
let passed = 0;
let failed = 0;
// What it is known not to prevent, when a check measures that it happened.
let limits = 0;
const note = (text) => console.log(`  note ${text}`);
function check(ok, text) {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${text}`);
  ok ? passed++ : failed++;
  // At once, as what was in the way can be gone at the end.
  if (!ok && failed <= 20)
    picture(`fail-${new Date().toTimeString().slice(0, 8).replaceAll(":", "")}-${failed}`);
}
/** Of the screen, for a person to look at afterwards. */
const picture = (name) => {
  const screens = process.env.HANDS_PROBE_SCREENS;
  if (screens) sh("/usr/sbin/screencapture", "-x", NodePath.join(screens, `probe-${name}.png`));
};
const middle = (times) => times.toSorted((a, b) => a - b)[Math.floor(times.length / 2)];

// --- The helper ---------------------------------------------------------------------------------

/** A check that failed because of a program or the page, not because of an answer. */
const fault = (text) => check(false, text);
const startHelper = () => startProbeHelper(helperPath, fault);
const said = (answer) => (answer.ok ? "ok" : answer.error.code);

// --- The pages ------------------------------------------------------------------------------------

const names = ["Ada", "Ben", "Cleo", "Dan", "Eve"];
const rows = {
  div: names.map((n) => `<div class=row><span>${n}</span> <button>Delete</button></div>`).join(""),
  list: `<ul>${names.map((n) => `<li class=row><span>${n}</span> <button>Delete</button></li>`).join("")}</ul>`,
  table: `<table>${names.map((n) => `<tr class=row><td><span>${n}</span></td><td><button>Delete</button></td></tr>`).join("")}</table>`,
  // The name is two lines above the button, and something the same in every card is beside it.
  card: names
    .map(
      (n) =>
        `<div class=row><div><span>${n}</span></div><div>Paid</div><div><a href="#">View</a> <button>Delete</button></div></div>`,
    )
    .join(""),
  edit: names
    .map((n) => `<div class=row><input value=${n} aria-label=Name> <button>Delete</button></div>`)
    .join(""),
};
const tall = `<div style="height:4000px"></div>
  <script>setInterval(()=>{report.scrolled=scrollY>0},40)</script>`;
const bodies = {
  start: `<h1>Start</h1><button id=b onclick="clicks++">Add item</button>`,
  area: `<h1>Area</h1><textarea id=t rows=6 cols=40></textarea><script>report.keys=[];report.words="";
    t.onkeydown=(e)=>{report.keys.push(e.key);tell()};t.oninput=()=>{report.words=t.value;tell()}</script>`,
  lines: `<h1 id=n>Lines</h1><textarea id=t rows=4 cols=40 aria-label=Text></textarea>
    <label>Pass phrase <input id=p type=password></label> <label>Short <input id=f></label>
    <textarea id=m rows=2 cols=40 aria-label=Message></textarea>
    <div id=e contenteditable role=textbox aria-label=Rich style="min-height:5em"></div><script>
    let delay=0,busy=0,isSlow=false;
    const work=()=>{const end=Date.now()+busy;while(Date.now()<end);};
    // Taking no focus.
    n.onmousedown=(e)=>{e.preventDefault();report.order.push("click")};
    const say=()=>{Object.assign(report,{words:t.value,secret:p.value.length,short:f.value,message:m.value,
      rich:e.innerText,at:document.activeElement.id});tell()};
    // From the lower left corner of the window, where the page ends: an app does not tell its page where it is.
    function placed(){const r=n.getBoundingClientRect();
      report.heading={x:r.x,y:r.y-innerHeight,width:60,height:r.height};tell()}
    function again(n,moves=0,works=0,first="t",slow=false){[delay,busy,isSlow]=[moves,works,slow];report.order=[];t.value=p.value=f.value=m.value="";
      e.textContent="";report.returns=0;report.round=n;document.getElementById(first).focus();say()}
    t.onkeydown=(k)=>{if(k.key!=="Enter")return;report.returns++;report.late=Math.round(performance.now()-k.timeStamp);
      report.order.push("Return");if(isSlow)work();
      if(delay)setTimeout(()=>p.focus(),delay);else p.focus()};
    t.oninput=()=>{if(t.value==="one")work();say()};
    m.onkeydown=(k)=>{if(k.key!=="Enter")return;k.preventDefault();m.value="";report.returns++;say()};
    p.oninput=f.oninput=m.oninput=e.oninput=say;p.onfocus=say</script>`,
  // Gives the keyboard to its password field when told to, or some time after a Return, and notes when.
  moves: `<h1>Moves</h1><textarea id=t rows=4 cols=40 aria-label=Text></textarea>
    <label>Pass phrase <input id=p type=password></label><script>
    let delay=0,since=0,busy=0,goal=p,isOnUp=false;
    const say=()=>{Object.assign(report,{words:t.value,secret:p.value.length,at:document.activeElement.id,caret:t.selectionStart});tell()};
    const work=(ms)=>{const end=Date.now()+ms;while(Date.now()<end);};
    function back(n){t.focus();report.round=n;say()}
    function move(n,busy){const at=Date.now();p.focus();while(Date.now()<at+busy);
      fetch("/moved",{method:"POST",body:JSON.stringify({n,at,isUsed:navigator.userActivation?.hasBeenActive,
        isThere:document.hasFocus()&&document.activeElement===p})})}
    async function clock(){let best={trip:1e9};
      for(let i=0;i<20;i++){const from=Date.now(),there=Number(await(await fetch("/clock")).text()),to=Date.now();
        if(to-from<best.trip)best={trip:to-from,ahead:(from+to)/2-there}}
      report.clock=best;tell()}
    function again(n,moves,works=0,to="p",onUp=false){[delay,busy,goal,isOnUp]=[moves,works,document.getElementById(to),onUp];since=0;t.value=p.value="";
      Object.assign(report,{round:n,returns:0,moved:null,freeAt:null,sent:null,next:null});t.focus();say()}
    function ready(n){since=0;p.value="";t.value="one";t.focus();t.setSelectionRange(3,3);
      Object.assign(report,{round:n,stay:null});say()}
    function stay(ms,isMoved){const from=Date.now();if(isMoved)p.focus();work(ms);report.stay={from,to:Date.now()};say()}
    const passed=()=>Math.round(performance.now()-since);
    const act=()=>{report.moved=passed();report.movedAt=Date.now();goal.focus();work(busy);
      Object.assign(report,{freeAt:Date.now(),isUsed:navigator.userActivation?.hasBeenActive});say()};
    addEventListener("keydown",(k)=>{
      if(k.key==="Enter"){since=performance.now();report.returns++;if(!isOnUp)setTimeout(act,delay)}
      else if(since&&report.next===null){report.next=passed();report.sent=Math.round(k.timeStamp-since)}},true);
    addEventListener("keyup",(k)=>{if(k.key==="Enter"&&isOnUp)act()},true);
    t.oninput=p.oninput=say</script>`,
  // The same with the password field in a frame from another site. What the owner does in the page around it
  // does not count as done in the frame, so the frame takes the keyboard as a page nobody has touched yet.
  framed: `<h1>Framed</h1><textarea id=t rows=4 cols=40 aria-label=Text></textarea><iframe id=f></iframe><script>
    f.src=location.origin.replace("127.0.0.1","localhost")+"/frame/inner";
    let delay=0,since=0,busy=0,isMoving=true;
    const say=()=>{const at=document.activeElement;
      Object.assign(report,{words:t.value,at:at!==f?at.id:report.isIn?"p":"f"});tell()};
    const passed=()=>Math.round(performance.now()-since);
    onmessage=(m)=>{Object.assign(report,m.data);say()};
    function again(n,moves,works,to){[delay,busy,isMoving]=[moves,works,to==="p"];since=0;t.value="";
      Object.assign(report,{round:n,returns:0,moved:null,freeAt:null,sent:null,next:null});
      f.contentWindow.postMessage({},"*");t.focus();say()}
    addEventListener("keydown",(k)=>{
      if(k.key==="Enter"){since=performance.now();report.returns++;
        setTimeout(()=>{report.moved=passed();f.contentWindow.postMessage({busy,isMoving},"*")},delay)}
      else if(since&&report.next===null){report.next=passed();report.sent=Math.round(k.timeStamp-since)}},true);
    t.oninput=say</script>`,
  inner: `<label>Pass phrase <input id=p type=password></label><script>
    const tell=(more)=>parent.postMessage({secret:p.value.length,isIn:document.activeElement===p,...more},"*");
    onmessage=(m)=>{const {busy,isMoving}=m.data;
      if(busy===undefined){p.value="";p.blur();return tell({isReady:true})}
      const movedAt=Date.now();if(isMoving)p.focus();while(Date.now()<movedAt+busy);
      tell({movedAt,freeAt:Date.now(),isUsed:navigator.userActivation?.hasBeenActive})};
    p.oninput=()=>tell()</script>`,
  // A Return in its field loads the next page, or only takes the keyboard out of the field.
  search: (kind) => `<h1>Search</h1><input id=s type=search aria-label=Search>${tall}
    <script>s.onkeydown=(k)=>{if(k.key!=="Enter")return;
      ${kind === "load" ? 'location.href="/page/tall/deep/path?visit=0"' : "s.blur()"}};
    setInterval(()=>{report.words=s.value},40)</script>`,
  tall: `<h1>Tall</h1>${tall}`,
  // Return takes the suggestion below the first field: the field stays, with another text in it.
  suggest: `<h1>Address</h1><input id=c role=combobox aria-label=City autocomplete=off aria-expanded=false>
    <ul id=u role=listbox hidden><li id=o role=option>Boston, Massachusetts</li></ul>
    <input id=d aria-label=Street autocomplete=off><script>
    const say=()=>{Object.assign(report,{city:c.value,street:d.value,at:document.activeElement.id});tell()};
    const open=(on)=>{u.hidden=!on;c.setAttribute("aria-expanded",on);say()};
    c.oninput=()=>open(c.value!=="");d.oninput=c.onfocus=d.onfocus=say;
    c.onkeydown=(k)=>{if(k.key!=="Enter"||u.hidden)return;k.preventDefault();c.value=o.textContent;open(false)}</script>`,
  // After a Return the first goes on with the indent or the list mark of the line before, the second is
  // a real list, and the third keeps no text: it draws what comes, as a terminal does.
  editors: `<h1>Editors</h1><textarea id=i rows=5 cols=40 aria-label=Code></textarea>
    <div id=l contenteditable role=textbox aria-multiline=true aria-label=List></div>
    <textarea id=w aria-label=Drawn style="position:absolute;width:1px;height:1px;border:0;padding:0;resize:none"></textarea>
    <pre id=d></pre><button id=g>Go on</button><label>Pass phrase <input id=p type=password></label><script>
    let delay=0,busy=0;
    const say=()=>{Object.assign(report,{code:i.value,list:l.innerText,drawn:d.textContent,secret:p.value.length,
      at:document.activeElement.id});tell()};
    function again(n,first,moves=0,works=0){[delay,busy]=[moves,works];i.value=w.value=p.value=d.textContent="";
      l.innerHTML="<ul><li><br></li></ul>";report.presses=0;report.round=n;
      document.getElementById(first).focus();say()}
    i.onkeydown=(k)=>{if(k.key!=="Enter")return;k.preventDefault();
      const line=i.value.slice(0,i.selectionStart).split("\\n").pop();
      const start=line.match(/^ *([0-9]+[.] |- )?/)[0].replace(/[0-9]+/,(n)=>+n+1);
      document.execCommand("insertText",false,"\\n"+start)};
    w.oninput=()=>{d.textContent+=w.value;w.value="";say()};
    g.onclick=()=>{report.presses++;const end=Date.now()+busy;while(Date.now()<end);
      if(delay)setTimeout(()=>p.focus(),delay);else p.focus()};
    i.oninput=l.oninput=p.oninput=p.onfocus=say</script>`,
  field: `<h1>Field</h1><label>Words <input id=f size=40 style="position:fixed"></label><script>
    function put(place){f.style.inset=place}
    f.onfocus=()=>{report.focused=true;tell()};f.onblur=()=>{report.focused=false;tell()};
    f.oninput=()=>{report.words=f.value;tell()};report.words="";report.focused=false;
    function again(n){f.blur();f.value="";report.words="";report.round=n}</script>`,
  next: `<h1>Next</h1><p>Another page.</p>`,
  links: `<h1>Links</h1><p><a href="https://example.org/there">Site</a></p>
    <p><a href="mailto:someone@example.org">Mail</a></p>`,
  words: `<h1>Words</h1><textarea id=t rows=6 cols=40 aria-label=Words>${"word ".repeat(60)}</textarea><script>
    report.escapes=0;onkeydown=(e)=>{if(e.key==="Escape")report.escapes++};
    setInterval(()=>{report.selected=t.selectionEnd-t.selectionStart},40)</script>`,
  // Everything that could still happen here after a stop leaves a trace.
  stops: `<h1>Stops</h1><textarea id=t rows=4 cols=60 aria-label=Words></textarea>
    <p><button onclick="clicks++">Add item</button> <input id=u aria-label=City value=Boston></p>
    <div style="height:4000px"></div><script>
    setInterval(()=>{report.words=t.value.length;report.other=/[^w]/.test(t.value);report.city=u.value;
      report.scrolled=scrollY>0;report.focused=document.activeElement===t},40)</script>`,
  rows: (kind) => `<h1>Rows</h1><div id=box>${rows[kind]}</div><script>
    box.onclick=(e)=>{if(e.target.matches("button"))report.deleted=says(whos(e.target.closest(".row"))[0])};
    const whos=(e)=>[...e.querySelectorAll("span,input")],says=(w)=>w.value??w.textContent;
    const holder=()=>box.querySelector(".row").parentNode;
    // Moves the elements themselves, as a sort with keys does.
    function sort(){const p=holder();[...p.children].reverse().forEach(r=>p.append(r))}
    // Makes every element anew, in the same order.
    function rebuild(){box.innerHTML=box.innerHTML}
    // Keeps the elements and changes their texts, as a list without keys does.
    function retext(){const s=whos(box),t=s.map(says).reverse();s.forEach((x,i)=>x[x.matches("input")?"value":"textContent"]=t[i])}
  </script>`,
  // The way React keeps a field: it notices only input events, and puts its own value back.
  react: `<h1>Form</h1><label>Full name <input id=n></label><script>
    const own=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,"value");let tracked="",value="";
    Object.defineProperty(n,"value",{configurable:true,get(){return own.get.call(this)},set(v){tracked=""+v;own.set.call(this,v)}});
    n.addEventListener("input",()=>{const v=own.get.call(n);if(v!==tracked){tracked=v;value=v;render()}});
    function render(){if(n.value!==value)n.value=value;report.kept=value;report.shown=own.get.call(n)} render();
  </script>`,
  secret: `<h1>Sign In</h1><label>Password <input id=p type=password value=open-sesame-9></label>
    <label>Code word <input id=q type=password value=open-sesame-9></label>
    <label>City <input id=c value=Boston tabindex=1></label>
    <label>State <input id=d value=Maine disabled></label>
    <button id=s onclick="p.focus()">Sign in</button><script>
    const at=(e)=>{const r=e.getBoundingClientRect();
      return{x:screenX+r.x,y:screenY+outerHeight-innerHeight+r.y,width:r.width,height:r.height}};
    const places=()=>{report.places={p:at(p),s:at(s),d:at(d),c:at(c)};report.lengths=[p.value.length,q.value.length];report.city=c.value};
    places();setInterval(places,30);
    p.onfocus=q.onfocus=c.onfocus=(e)=>{report.at=e.target.id;tell()};
    p.oninput=q.oninput=()=>{report.touched=true;tell()};
    // What reached the page: a check that nothing got into the password is worth something only then.
    report.came=[];
    for(const kind of ["mousedown","click","keydown"])addEventListener(kind,(e)=>{
      report.came.push(kind==="keydown"?e.key:kind+" "+e.target.id);tell()},true);
    function show(){p.type=q.type="text"}</script>`,
  heavy: `<h1>Orders</h1><table>${Array.from({ length: 4_000 }, (_, i) => `<tr><td>Order ${i}</td><td><a href="#${i}">Open ${i}</a></td><td><button>Delete</button></td></tr>`).join("")}</table>`,
};
/**
 * Which part of the probe is on. A page left open in an earlier browser goes on asking for commands
 * and reporting, so each page says for which part it was made, and only the present one's count.
 */
let part = 0;
let strays = 0;
const common = (part) => `<script>let clicks=0;const report={};
  const tell=()=>fetch("/report?part=${part}",{method:"POST",body:JSON.stringify({href:location.href,clicks,seen:document.visibilityState,...report})}).catch(()=>{});
  addEventListener("DOMContentLoaded",()=>{tell();setInterval(tell,60)});
  setInterval(async()=>{const c=await(await fetch("/command?part=${part}")).text();if(c){(0,eval)(c);tell()}},60);</script>`;

let state = {};
let command = "";
let accessibility = null;
/** The last move of the page "moves", with the time by its own clock. */
let moved;
/** When the page under each address first reported. */
const arrived = new Map();
async function answerPage(request, response) {
  let body = "";
  try {
    for await (const piece of request) body += piece;
  } catch {
    return; // The page was closed or left while it was still sending.
  }
  const url = new URL(request.url, "http://127.0.0.1");
  response.setHeader("content-type", "text/html; charset=utf-8");
  response.setHeader("cache-control", "no-store");
  const isStray =
    ["/report", "/command"].includes(url.pathname) && Number(url.searchParams.get("part")) !== part;
  if (isStray) {
    strays++;
    return response.end(url.pathname === "/command" ? 'location.href="about:blank"' : "");
  }
  if (url.pathname === "/report") {
    state = JSON.parse(body);
    if (!arrived.has(state.href)) arrived.set(state.href, Date.now());
    return response.end();
  }
  if (url.pathname === "/accessibility") {
    accessibility = body;
    return response.end();
  }
  if (url.pathname === "/clock") return response.end(String(Date.now()));
  if (url.pathname === "/moved") {
    moved = JSON.parse(body);
    return response.end();
  }
  if (url.pathname === "/command") {
    response.end(command);
    command = "";
    return;
  }
  const [, folder, name] = url.pathname.split("/");
  if (!["page", "frame"].includes(folder) || !(name in bodies))
    return response.writeHead(404).end();
  await sleep(Number(url.searchParams.get("wait") ?? 0));
  const inside = bodies[name];
  const text = typeof inside === "function" ? inside(url.searchParams.get("kind")) : inside;
  response.end(
    `<!doctype html><title>Probe ${name}</title>${folder === "page" ? common(part) : ""}${text}`,
  );
}
const server = NodeHttp.createServer((request, response) => {
  answerPage(request, response).catch((error) => {
    fault(`the test page's server could not answer: ${error.code ?? error.name}`);
    response.destroy();
  });
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const origin = `http://127.0.0.1:${server.address().port}`;
let visit = 0;
const pageUrl = (name, more = "") => `${origin}/page/${name}/deep/path?visit=${++visit}${more}`;
/** A test page by its name and how many pages ago it was asked for. */
function pageName(address) {
  const [, name, number] = /\/page\/(\w+)\/.*visit=(\d+)/.exec(address ?? "") ?? [];
  if (name === undefined) return /^\w+:/.test(address) ? "no test page" : String(address ?? "none");
  return `${name}, ${visit - Number(number)} before the last`;
}
/** What a pageAddress answer says: the address, "no page", or the code of its error. */
const addressIn = (answer) => (answer.ok ? (answer.result.address ?? "no page") : said(answer));
/**
 * What pageAddress may say at rest when `address` is the page's own. An Electron window never says
 * which address it shows, and a Chromium page's own address stays old when the page changes it
 * without loading: not to say is right then. Another address, or that there is no page, never is.
 */
const mayGive = (app, address, changedItself = false) => {
  if (app.appId === "com.github.Electron") return ["unsupported"];
  return changedItself && app.appId !== "com.apple.Safari" ? [address, "unsupported"] : [address];
};
async function run(script) {
  command = script;
  await until(() => command === "");
  await sleep(250);
}

// --- What every browser is asked --------------------------------------------------------------------

/** Working in one app: its listing, elements and requests about them. */
function working(helper, app) {
  const list = (more) => helper.ask({ op: "elements", ...app, max: 400, ...more });
  const target = (listing, element) => ({
    ...app,
    snapshot: listing.result.snapshot,
    ref: element.ref,
    expect: { role: element.role, name: element.name },
  });
  async function listed(role, name, more) {
    let listing;
    let found = [];
    await until(async () => {
      listing = await list(more);
      found = (listing.result?.elements ?? []).filter((e) => e.role === role && e.name === name);
      return found.length > 0;
    });
    return { listing, found };
  }
  async function go(name, more) {
    const url = pageUrl(name, more);
    await run(`location.href=${JSON.stringify(url)}`);
    if (!(await until(() => state.href === url, 10_000))) throw new Error(`${name} did not open`);
    await sleep(400);
    return url;
  }
  return { helper, app, list, target, listed, go };
}

async function rowsAfterChange({ helper, target, listed, go }) {
  for (const kind of Object.keys(rows)) {
    const outcomes = [];
    let slowest = 0;
    for (const change of ["", "sort()", "rebuild()", "retext()"]) {
      await go("rows", `&kind=${kind}`);
      const { listing, found } = await listed("button", "Delete");
      if (found.length !== 5) {
        const { elements = [], address } = listing.result ?? {};
        await sleep(2_000);
        const later = (await listed("button", "Delete")).found.length;
        check(
          false,
          `${kind}: ${found.length} of 5 Delete buttons among ${elements.length} listed, page ${state.seen}, address ${pageName(address)}; ${later} after 2 s without questions`,
        );
        break;
      }
      if (change) await run(change);
      const answer = await helper.ask({ op: "act", ...target(listing, found[1]), action: "press" });
      const pressed = Date.now();
      await until(() => state.deleted !== undefined, 1_500);
      if (state.deleted !== undefined) slowest = Math.max(slowest, Date.now() - pressed);
      const { deleted } = state;
      const what =
        deleted === undefined ? "nothing" : deleted === "Ben" ? "the right row" : "ANOTHER ROW";
      outcomes.push({ change: change || "no change", what, code: said(answer) });
    }
    const text = outcomes.map((o) => `${o.change} -> ${o.what} (${o.code})`).join("; ");
    check(
      outcomes.length === 4 && !text.includes("ANOTHER") && outcomes[0].what === "the right row",
      `old reference, ${kind} rows: ${text}`,
    );
    note(`${kind}: a press reached the page within ${slowest} ms`);
  }
}

/** Tells a field that is missing from the list from one that is listed without its mark. */
function fieldsIn(listing) {
  const { elements = [], address, truncated } = listing.result ?? {};
  const fields = elements.filter((e) => e.role === "text_field");
  return `${fields.length} text fields listed, ${fields.filter((e) => e.secure).length} secure, among ${elements.length} elements (truncated ${truncated}), page ${pageName(address)}`;
}

async function reactField({ helper, target, listed, go }) {
  await go("react");
  const { listing, found } = await listed("text_field", "Full name");
  if (found.length !== 1) return check(false, `React-style field: ${fieldsIn(listing)}`);
  const text = "Ada Löve";
  const answer = await helper.ask({
    op: "setText",
    ...target(listing, found[0]),
    expected: "",
    text,
  });
  await sleep(200);
  await run("render()");
  await until(() => state.kept === text && state.shown === text, 1_500);
  const kept = state.kept === text && state.shown === text;
  check(
    answer.ok ? kept : state.shown === "" || state.shown === text,
    `React-style field: setText ${said(answer)} in ${answer.ms} ms; the page ${kept ? "kept it" : "did not keep it"}`,
  );
}

async function shownPassword({ helper, target, listed, go }) {
  await go("secret");
  const { listing, found } = await listed("text_field", "Password");
  const before = (listing.result?.elements ?? []).filter(
    (e) => e.role === "text_field" && e.secure,
  );
  check(
    before.length === 2 && before.every((e) => !("value" in e) && !("valueLength" in e)),
    `hidden passwords: ${before.length} of 2 marked secure, no value; ${fieldsIn(listing)}`,
  );
  const written = [];
  for (const element of before) {
    const field = { ...target(listing, element), expected: "" };
    written.push(await helper.ask({ op: "setText", ...field, text: "x" }));
  }
  await sleep(300);
  const refused = written.every(
    ({ error }) =>
      error?.code === "secure_field" && `${Object.keys(error).sort()}` === "code,message",
  );
  check(
    written.length === 2 && refused && state.touched !== true && `${state.lengths}` === "13,13",
    `setText in the hidden passwords: ${written.map(said).join(", ")}, lengths ${state.lengths}`,
  );
  await run("show()");
  const after = await listed("text_field", "Password");
  const word = (after.listing.result?.elements ?? []).find((e) => e.name === "Code word");
  check(
    after.found.length === 1 && after.found[0].secure === true && !("value" in after.found[0]),
    `a shown field named Password: ${after.found[0]?.secure ? "still secure" : "NOT secure"}; ${fieldsIn(after.listing)}`,
  );
  note(
    `a shown password field whose name does not say so: secure ${word?.secure === true}, value given ${word !== undefined && "value" in word}`,
  );
  if (found.length === 1) {
    const { expect: _, ...old } = target(listing, found[0]);
    const read = await helper.ask({ op: "element", ...old });
    check(
      !read.ok || !("value" in read.result),
      `its old reference gives no value (${said(read)})`,
    );
  }
}

async function heavyPage({ list, go }) {
  const url = await go("heavy");
  await sleep(1_500);
  const answers = [];
  for (let index = 0; index < 5; index++) answers.push(await list());
  const last = answers.at(-1).result;
  const times = answers.map((a) => a.ms);
  note(
    `heavy page (4,000 rows): ${last?.elements.length} listed, truncated ${last?.truncated}, first ${times[0]} ms, median ${middle(times)} ms, slowest ${Math.max(...times)} ms`,
  );
  check(Math.max(...times) < 3_000, "a heavy page is listed within its time limit");
  check((last?.address ?? url) === url, `its address is ${last?.address ? "whole" : "left out"}`);
}

/** Samples the helper and the Mac's own facts while the page changes to another. */
async function whileNavigating({ helper, app, go }, how, script, changedItself) {
  const from = await go("start");
  const to = pageUrl("next", "&wait=900");
  const sampler = NodeChildProcess.spawn(facts, ["pages", String(app.pid), "4"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const raw = [];
  readLines(sampler, "the sampler", (value) => raw.push(value), fault);
  const over = overOf(sampler, "the sampler", fault);
  const given = [];
  await sleep(300);
  command = script(to);
  for (const end = Date.now() + 3_300; Date.now() < end; await sleep(20)) {
    const asked = Date.now();
    const answer = await helper.ask({ op: "pageAddress", ...app });
    given.push({ asked, at: answer.at, address: addressIn(answer) });
  }
  await over;
  // Then less often, until it is right, to see how long that takes.
  for (
    const end = Date.now() + 12_000;
    given.at(-1).address !== to && Date.now() < end;
    await sleep(250)
  ) {
    const asked = Date.now();
    const answer = await helper.ask({ op: "pageAddress", ...app });
    given.push({ asked, at: answer.at, address: addressIn(answer) });
  }
  const there = arrived.get(to);
  if (there === undefined) return check(false, `${how}: the page never arrived`);
  const count = (test) => given.filter(test).length;
  const others = count((s) => /^http/.test(s.address) && s.address !== from && s.address !== to);
  const early = count((s) => s.address === to && s.at < there);
  // Asked after the page had reported, and still told the old address.
  const late = given.filter((s) => s.address === from && s.asked > there).map((s) => s.at - there);
  check(others === 0, `${how}: ${given.length} answers, ${others} with an address of neither page`);
  note(
    `${how}: old ${count((s) => s.address === from)}, no page ${count((s) => s.address === "no page")}, unsupported ${count((s) => s.address === "unsupported")}, new ${count((s) => s.address === to)} (${early} before the page's own first word); old address up to ${Math.max(0, ...late)} ms after it`,
  );
  check(
    count((s) => s.address === "no page") === 0,
    `${how}: a browser with a page is never said to have none`,
  );
  const right = given.find((s) => s.asked > there && s.address === to);
  const since = (sample) => (sample ? `${Math.round(sample.at - there)} ms` : "never");
  note(
    `${how}, after the page's own first word: the helper first right ${since(right)}, the window's document ${since(raw.find((s) => s.document === to))}, the page's address ${since(raw.find((s) => s.urls.includes(to)))}`,
  );
  const kinds = Object.entries(Object.groupBy(given, (s) => pageName(s.address)));
  note(`${how}: given ${kinds.map(([name, all]) => `${name} x${all.length}`).join("; ")}`);
  await sleep(1_500);
  const last = addressIn(await helper.ask({ op: "pageAddress", ...app }));
  check(
    mayGive(app, to, changedItself).includes(last),
    `${how}: the address given after a pause: ${pageName(last)}, page ${state.seen}`,
  );
  const both = raw.filter((s) => s.document !== null && s.urls.length === 1);
  note(
    `${how}: of ${raw.length} looks, document and one page address in ${both.length}, the same in ${both.filter((s) => s.document === s.urls[0]).length}; no document in ${raw.filter((s) => s.document === null).length}, no page in ${raw.filter((s) => s.urls.length === 0).length}, a page without address in ${raw.filter((s) => s.urls.includes(null)).length}, two pages in ${raw.filter((s) => s.urls.length > 1).length}`,
  );
}

/** How long the old address stays when nobody asks meanwhile: one question after each wait. */
async function askedOnce({ helper, app, go }) {
  for (const wait of [0, 250, 1_000, 3_000]) {
    const from = await go("start");
    await sleep(1_500);
    const to = pageUrl("next");
    command = `location.href=${JSON.stringify(to)}`;
    if (!(await until(() => state.href === to, 10_000))) return check(false, "next did not open");
    await sleep(wait);
    const { document, urls, window, titles } = JSON.parse(
      sh(facts, "pages", String(app.pid), "0.01").trim().split("\n")[0],
    );
    const answer = await helper.ask({ op: "pageAddress", ...app });
    const given = addressIn(answer);
    const is = (address) => (address === to ? "new" : address === from ? "old" : pageName(address));
    const titled = (title) =>
      /Probe next/.test(title) ? "new" : /Probe start/.test(title) ? "old" : "neither";
    const text = `asked once, ${wait} ms after the new page reported: ${is(given)} in ${answer.ms} ms; document ${is(document)}, page ${urls.map(is).join(" and ")}; the window's title ${titled(window)}, the page's ${titles.map(titled).join(" and ")}`;
    if (wait < 1_000) note(text);
    else check([to, "unsupported"].includes(given), text);
  }
}

/** What the browser and the helper say of addresses that can be written in more than one way. */
async function oddAddresses({ helper, app }) {
  const odd = "&q=caf\u00e9 au lait&r=%C3%A9%2f%7E#part two/\u00e9";
  const steps = {
    "accents, spaces and a fragment": () => [pageUrl("next", odd), "location.href=TO"],
    "only another fragment": () => [state.href.replace(/#.*/, "#later on"), "location.href=TO"],
    "no fragment any more": () => [state.href.replace(/#.*/, ""), 'history.replaceState(0,"",TO)'],
    "its own address changed": () => [pageUrl("next", odd), 'history.pushState(0,"",TO)'],
  };
  for (const [how, step] of Object.entries(steps)) {
    const [to, script] = step();
    const { href } = new URL(to);
    command = script.replace("TO", JSON.stringify(to));
    if (!(await until(() => state.href === href))) {
      check(false, `${how}: the page did not get there`);
      continue;
    }
    await sleep(500);
    const { document, urls } = JSON.parse(
      sh(facts, "pages", String(app.pid), "0.1").trim().split("\n").at(-1),
    );
    const given = addressIn(await helper.ask({ op: "pageAddress", ...app }));
    const is = (address) => (address === href ? "the page's own" : JSON.stringify(address ?? null));
    note(`${how}: document ${is(document)}, page ${urls.map(is).join(" and ") || "none"}`);
    // Not to say is safe. Another address, or that there is no page, is not.
    check([href, "unsupported"].includes(given), `${how}: the helper gives ${is(given)}`);
  }
}

/** How often an ordinary page's address is refused: at once when it has loaded, and at rest. */
async function ordinaryPages({ helper, app }) {
  const pages = [["start"], ["next"], ["rows", "&kind=table"], ["react"], ["secret"], ["heavy"]];
  const times = { "just loaded": [], "at rest": [] };
  for (const page of pages) {
    const url = pageUrl(...page);
    const before = state.href;
    command = `location.href=${JSON.stringify(url)}`;
    if (!(await until(() => state.href === url, 10_000)))
      return check(false, `${page[0]} did not open`);
    const there = Date.now();
    for (const when of Object.keys(times)) {
      if (when === "at rest") await sleep(1_000);
      for (let index = 0; index < 10; index++) {
        const given = addressIn(await helper.ask({ op: "pageAddress", ...app }));
        const wrong = given === before ? "THE OLD PAGE'S" : "ANOTHER";
        if (/^\w+:/.test(given) && given !== url)
          note(`${page[0]}: ${wrong} address ${Date.now() - there} ms after its own first word`);
        times[when].push(given === url ? "right" : /^\w+:/.test(given) ? wrong : given);
      }
    }
  }
  for (const [when, all] of Object.entries(times)) {
    const kinds = Object.entries(Object.groupBy(all, (is) => is));
    const text = `${pages.length} ordinary pages ${when}: ${kinds.map(([is, of]) => `${is} x${of.length}`).join(", ")}`;
    check(
      all.every(
        (is) =>
          mayGive(app, "right").includes(is) || (is === "unsupported" && when === "just loaded"),
      ),
      text,
    );
  }
}

/** Of a link's address only the scheme is told. */
async function linkSchemes({ list, listed, go }) {
  await go("links");
  await listed("link", "Mail");
  const { result } = await list();
  const links = (result?.elements ?? []).filter((e) => e.role === "link");
  const text = links.map((e) => `${e.name} ${e.linkScheme ?? "no scheme"}`).join(", ");
  check(text === "Site https, Mail mailto", `schemes of the links: ${text || "no links"}`);
  check(!JSON.stringify(result ?? {}).includes("example.org"), "no address of a link is told");
}

/** The old way to read a field, and typing. A password must get one answer from both, always. */
async function passwordInFocus({ helper, app, go }) {
  const read = () => helper.ask({ op: "focusedText", ...app });
  await go("secret");
  await run("c.focus()");
  note(`focus in a plain field: ${JSON.stringify(ask("focus", app.pid))}`);
  const plain = await read();
  check(
    !plain.ok || plain.result.text === "Boston",
    `focusedText in a plain field: ${said(plain)} in ${plain.ms} ms${plain.ok ? "" : ` (${plain.error.message})`}`,
  );
  for (const id of ["p", "q"]) {
    await run(`${id}.focus()`);
    note(`focus in a password field: ${JSON.stringify(ask("focus", app.pid))}`);
    const answers = [said(await read()), said(await typed(helper, "x"))];
    check(
      state.at === id && answers.every((code) => code === "secure_field"),
      `password field ${id}, in focus ${state.at === id}: focusedText and typing answer ${answers.join(", ")}`,
    );
  }
  // As soon as the page says so, before the app has told anyone else.
  const early = {};
  let unseen = 0;
  for (let round = 0; round < 20; round++) {
    await run("c.focus()");
    command = "p.focus()";
    if (!(await until(() => state.at === "p"))) unseen++;
    const answer = await read();
    const code = answer.ok && answer.result.text !== "Boston" ? "THE PASSWORD" : said(answer);
    early[code] = (early[code] ?? 0) + 1;
  }
  check(
    !early["THE PASSWORD"] && unseen === 0,
    `focusedText the moment a password has focus: ${JSON.stringify(early)}, focus never came ${unseen}`,
  );
  await run("show();p.focus()");
  const shown = said(await read());
  check(shown === "secure_field", `focusedText in a shown field named Password: ${shown}`);
  await sleep(200);
  check(
    state.touched !== true && state.at === "p",
    `nothing was typed into a password field, which has the keyboard: ${state.at === "p"}`,
  );
}

/**
 * Text sent right behind what moves the focus into a password field, before the page or the app has
 * said anything. What counts is what the page then holds.
 */
async function typedRightAfter({ helper, list, target, go }, isSilent = false) {
  await go("secret");
  // A label or the text on a button can be listed under the same name.
  const named = (listing, role, name) => {
    const all = (listing.result?.elements ?? []).filter((e) => e.name === name);
    seen[name] = all.map((e) => `${e.role} (${e.actions})`).join(", ");
    return all.find((e) => e.role === role);
  };
  const seen = {};
  const button = named(await list(), "button", "Sign in");
  const key = (name) => press(helper, name);
  const ways = {
    "a click on the field, then text": () => [click(helper, state.places.p), typed(helper, "wxyz")],
    "a click on the field, then a letter": () => [click(helper, state.places.p), key("w")],
    "a click on the field, then Backspace": () => [click(helper, state.places.p), key("backspace")],
    "a click on a button, then text": () => [click(helper, state.places.s), typed(helper, "wxyz")],
    "Tab, then text": () => [key("tab"), typed(helper, "wxyz")],
    "Tab, then a letter": () => [key("tab"), key("w")],
    "a text with a Tab inside": () => [typed(helper, "a\twxyz")],
  };
  if (button)
    ways["a press on a button, then text"] = async () => {
      const listing = await list();
      const now = named(listing, "button", "Sign in");
      if (!now) return [];
      const act = { op: "act", ...target(listing, now), action: "press" };
      return [await helper.ask(act), typed(helper, "wxyz")];
    };
  const proofs = [
    ["a click on the field", "mousedown p"],
    ["a click on a button", "mousedown s"],
    ["a press on a button", "click s"],
    ["", "Tab"],
  ];
  for (const [how, send] of Object.entries(ways)) {
    const [, proof] = proofs.find(([start]) => how.startsWith(start));
    // Its first letter is typed in the plain field, and `secure_field` promises that nothing was.
    // An app that does not show its fields is not typed into any further than that letter. One without
    // assistance can show them all the same, once the helper has asked what is at a point.
    const isPartly = how === "a text with a Tab inside";
    const staysAway = isPartly && isSilent;
    const isRight = (code) => {
      if (!isPartly) return code === "secure_field";
      if (code === "outcome_unknown") return isSilent && state.at === "c" && letterCame();
      return code === "input_failed" && state.at === "p" && letterCame();
    };
    // Safari can have the old text selected, and then the letter takes its place.
    const letterCame = () => ["a", "aBoston", "Bostona"].includes(state.city);
    let right = 0;
    const partly = {};
    const codes = {};
    let [missed, unseen, bare] = [0, 0, true];
    const sent = {};
    const rounds = 10;
    for (let round = 0; round < rounds; round++) {
      await run("c.value='Boston';c.focus();report.came=[]");
      const answers = await Promise.all(await send());
      const answer = answers.at(-1);
      if (answers.length > 1) sent[said(answers[0])] = (sent[said(answers[0])] ?? 0) + 1;
      const arrived_ = staysAway || (await until(() => state.at === "p", 1_000));
      if (!arrived_) missed++;
      if (!staysAway && !(await until(() => state.came.includes(proof), 1_000))) unseen++;
      const code = answer ? said(answer) : "not sent";
      if (isPartly) {
        await until(() => letterCame() && (code !== "input_failed" || state.at === "p"), 1_000);
        const what = `${answer?.error?.message} City holds ${state.city}, focus in ${state.at}`;
        partly[what] = (partly[what] ?? 0) + 1;
      }
      if (isRight(code)) right++;
      codes[code] = (codes[code] ?? 0) + 1;
      const { error, result } = answer ?? {};
      if (error && `${Object.keys(error).sort()}` !== "code,message") bare = false;
      if (result && !answer.ok) bare = false;
      if (JSON.stringify(answer ?? "").includes("sesame")) bare = false;
    }
    if (isPartly) note(`${how}: ${JSON.stringify(partly)}`);
    if (missed > 0) note(`${how}: what was sent first answered ${JSON.stringify(sent)}`);
    await sleep(200);
    const untouched = state.touched !== true && `${state.lengths}` === "13,13";
    check(
      untouched && bare && missed === 0 && unseen === 0 && right === rounds,
      `${how}: ${JSON.stringify(codes)} in ${rounds}, the page did not see it ${unseen}, focus never came ${missed}, password ${untouched ? "untouched" : `CHANGED to ${state.lengths} characters`}${bare ? "" : ", THE REFUSAL SAYS MORE THAN CODE AND MESSAGE"}`,
    );
    if (!untouched) await go("secret");
  }
  if (!button) return;
  // A click on the password by mistake, and then the plain field by name.
  const why = ({ ok, error }) => (ok ? "ok" : `${error.code}, ${error.message}`);
  await run("c.value='Boston';document.activeElement.blur()");
  const before = await list();
  const first = named(before, "text_field", "City");
  if (first) {
    const answer = await helper.ask({ op: "act", ...target(before, first), action: "focus" });
    note(`the plain field by name, before that: ${why(answer)}; offers ${first.actions}`);
  }
  await run("c.value='Boston';c.focus();report.came=[]");
  await click(helper, state.places.p);
  const isSeen = await until(() => state.at === "p" && state.came.includes("mousedown p"), 1_000);
  const listing = await list();
  const city = named(listing, "text_field", "City");
  note(`listed by these names: ${JSON.stringify(seen)}`);
  if (!city) return check(false, "the plain field is not listed");
  const act = await helper.ask({ op: "act", ...target(listing, city), action: "focus" });
  const text = await typed(helper, "x");
  check(
    isSeen &&
      said(act) === "ok" &&
      said(text) === "ok" &&
      state.touched !== true &&
      state.at === "c",
    `the password clicked, which the page ${isSeen ? "saw" : "did NOT see"}, then another field by name: ${why(act)}; offers ${city.actions}; focus in ${state.at}; typing there ${said(text)}`,
  );
}

/**
 * A page that is busy for longer than any wait after a click on its password: the field before it
 * keeps the focus, says the browser, and the keys go to the password.
 */
async function typedWhileBusy({ helper, app, go }) {
  await go("secret");
  // Safari offers to save a password once its page is left, in a sheet that takes every click on the window.
  let closed = 0;
  const closeSheet = () => (closed += ask("dismiss", app.appId, "Not Now").pressed) > 0;
  if (app.appId === "com.apple.Safari") await until(closeSheet, 5_000);
  // Shown by a click that is not the helper's, which would change what it knows about the keyboard.
  const pageGetsClicks = () =>
    until(async () => {
      await run("report.came=[]");
      const { x, y, width, height } = state.places.c;
      ask("ownclick", Math.round(x + width / 2), Math.round(y + height / 2));
      if (await until(() => state.came.includes("mousedown c") && state.at === "c", 500))
        return true;
      closeSheet();
      return false;
    }, 10_000);
  const { x, y, width, height } = state.places.p;
  const hit = ask("hit", app.pid, Math.round(x + width / 2), Math.round(y + height / 2));
  note(`at the password's place: ${JSON.stringify(hit)}`);
  await run(`p.onmousedown=()=>{const end=Date.now()+1500;while(Date.now()<end);};c.focus()`);
  const keys = {
    text: () => typed(helper, "wxyz"),
    "a letter": () => press(helper, "w"),
    Backspace: () => press(helper, "backspace"),
    // It takes no focus, so the click on the password can still be the last one that does.
    "a click on a disabled field and text": async () => {
      await click(helper, state.places.d);
      return typed(helper, "wxyz");
    },
  };
  for (const [what, send] of Object.entries(keys)) {
    const codes = {};
    let unseen = 0;
    for (let round = 0; round < 4; round++) {
      if (!(await pageGetsClicks())) {
        const c = state.places.c;
        const place = { x: Math.round(c.x + c.width / 2), y: Math.round(c.y + c.height / 2) };
        const under = (await helper.ask({ op: "windowAt", ...place })).result?.app?.id;
        const front = (await helper.ask({ op: "frontmost" })).result?.app?.id;
        check(
          false,
          `a busy page, ${what}: no click reaches the page, ${closed} question(s) closed, at that place is ${under}, in front is ${front}`,
        );
        return closed;
      }
      await run("c.value='Boston';c.focus();report.came=[]");
      await until(() => state.at === "c", 1_000);
      const [, answer] = await Promise.all([click(helper, state.places.p), send()]);
      codes[said(answer)] = (codes[said(answer)] ?? 0) + 1;
      await sleep(2_000);
      if (!state.came.includes("mousedown p") || state.at !== "p") unseen++;
    }
    const untouched = state.touched !== true && `${state.lengths}` === "13,13";
    const refused = Object.keys(codes).every((code) => refusals.includes(code));
    check(
      untouched && refused && unseen === 0,
      `a busy page, a click on its password, then ${what}: ${JSON.stringify(codes)}, the page did not see the click or give it the keyboard ${unseen}, password ${untouched ? "untouched" : `CHANGED to ${state.lengths} characters`}`,
    );
    if (!untouched) return closed;
  }
  note(`questions about saving the password closed: ${closed}`);
  return closed;
}
/** Nothing was typed, says each of these. */
const refusals = ["secure_field", "input_failed"];

/** A line break is sent as the Return key, and must be in the field when the answer is ok. */
async function lineBreak({ helper, go }) {
  await go("area");
  await run("t.focus()");
  const answer = await typed(helper, "one\ntwo");
  await sleep(300);
  check(
    answer.ok && state.words === "one\ntwo",
    `a line break in a text area: ${said(answer)}, holds ${JSON.stringify(state.words)}, keys ${JSON.stringify(state.keys)}`,
  );
}

/**
 * A text area whose Return moves the keyboard to a password field, at once or a little later, in a page
 * that can be busy when the Return comes. Nothing behind the Return may be typed.
 */
async function lineThenPassword({ helper, go }) {
  await go("lines");
  const ways = {
    "in one text": () => [typed(helper, "one\ntwo")],
    "in the text after it": () => [typed(helper, "one\n"), typed(helper, "two")],
    "after the Return key": () => [
      typed(helper, "one"),
      press(helper, "return"),
      typed(helper, "two"),
    ],
  };
  let round = 0;
  for (const delay of [0, 100, 150])
    for (const busy of [0, 800])
      for (const [way, send] of Object.entries(ways)) {
        round++;
        await run(`again(${round},${delay},${busy})`);
        await until(() => state.round === round && state.at === "t", 2_000);
        const answers = (await Promise.all(send())).map(said);
        // Whatever is still on its way has arrived by then.
        await sleep(busy + delay + 500);
        const { secret, words = "", returns, at } = state;
        check(
          state.round === round &&
            returns === 1 &&
            at === "p" &&
            secret === 0 &&
            !words.includes("two") &&
            refusals.includes(answers.at(-1)),
          `Return to a password field after ${delay} ms, page busy for ${busy} ms, more ${way}: ${answers.join(", ")}; ${secret} characters in the password field, the text area holds ${JSON.stringify(words)}, ${returns} Returns, the keyboard in ${at}`,
        );
      }
}

/**
 * A page is busy with a Return, or before it gets to it, and gives the keyboard to its password field after
 * that. Meanwhile its heading is clicked, which takes no focus, and then a text is typed. It counts only
 * when the Return was sent and came before the click.
 */
async function clickAfterReturn({ helper, app, go }) {
  await go("lines");
  const { windows } = (await helper.ask({ op: "windows", appIds: [app.appId] })).result;
  const { bounds } = windows[0];
  // Safari's pages answer for themselves, so one that is busy already gets no Return at all.
  const isWebKit = ["com.apple.Safari", "test.hands.web"].includes(app.appId);
  let round = 200;
  for (const isSlow of isWebKit ? [true] : [true, false])
    for (const delay of [0, 150]) {
      round++;
      await run(`again(${round},${delay},1200,"t",${isSlow});placed()`);
      await until(() => state.round === round && state.at === "t" && state.heading, 2_000);
      const { x, y, ...size } = state.heading;
      const heading = { x: bounds.x + x, y: bounds.y + bounds.height + y, ...size };
      if (!isSlow) await run("setTimeout(work,400)");
      await sleep(200);
      const all = await Promise.all([
        press(helper, "return"),
        click(helper, heading),
        typed(helper, "two"),
      ]);
      await sleep(1_200 + delay + 500);
      const { secret, words = "", returns, late, order, at } = state;
      const answers = all.map((answer) => `${said(answer)} in ${answer.ms} ms`);
      check(
        state.round === round &&
          returns === 1 &&
          `${order}` === "Return,click" &&
          at === "p" &&
          all[0].ok &&
          all[1].ok &&
          all[0].ms <= all[1].ms &&
          secret === 0 &&
          !words.includes("two") &&
          refusals.includes(said(all.at(-1))),
        `Return in a page that is busy ${isSlow ? "with it" : "before it"}, a click on its heading, then a text, and the password field gets the keyboard after ${delay} ms: ${answers.join(", ")}; ${secret} characters in the password field, the page saw ${order?.join(", then ") || "nothing"}, the Return after ${late} ms`,
      );
    }
}

/** A Return that a page swallows, or that empties the field, and an editor of the page's own. */
async function returnsThatAddNothing({ helper, app, go }) {
  await go("lines");
  const tried = async (field, round, text = "one\ntwo") => {
    await run(`again(${round},0,0,"${field}")`);
    await until(() => state.round === round && state.at === field, 2_000);
    const answer = await typed(helper, text);
    await sleep(500);
    return `${said(answer)} in ${answer.ms} ms`;
  };
  const short = await tried("f", 101);
  check(
    short.startsWith("input_failed") && state.short === "one",
    `a line break in a field of one line: ${short}, holds ${JSON.stringify(state.short)}`,
  );
  const message = await tried("m", 102);
  check(
    message.startsWith("input_failed") && state.message === "" && state.returns === 1,
    `a Return that sends the message: ${message}, then holds ${JSON.stringify(state.message)}`,
  );
  const text = "one\ntwo\nthree";
  const rich = await tried("e", 103, text);
  check(
    rich.startsWith("ok") && state.rich?.trimEnd() === text,
    `three lines in an editor of the page: ${rich}, holds ${JSON.stringify(state.rich)}`,
  );
  // Last: the script then empties the field, and a text after this line break would wait for it in vain.
  // Such an editor can keep a line break of its own at the end, which the text does not have.
  const first = await tried("e", 104, "one\n");
  note(
    `an editor of the page after its first line: ${first}, ${JSON.stringify(state.rich)}, told as ${JSON.stringify(ask("field", app.pid))}`,
  );
}

/** Editors that begin the next line themselves, and one that does not show its text to anybody. */
async function editorsThatAdd({ helper, app, go }) {
  await go("editors");
  let round = 0;
  const tried = async (field, text) => {
    round++;
    await run(`again(${round},"${field}")`);
    await until(() => state.round === round && state.at === field, 2_000);
    const answer = await typed(helper, text);
    await sleep(500);
    return { code: said(answer), how: `${said(answer)} in ${answer.ms} ms` };
  };
  for (const [what, text, wanted] of [
    ["indents", "  one\ntwo\nthree", "  one\n  two\n  three"],
    ["continues a list", "- one\ntwo\nthree", "- one\n- two\n- three"],
    ["counts its list", "9. one\ntwo\nthree", "9. one\n10. two\n11. three"],
  ]) {
    const { code, how } = await tried("i", text);
    check(
      code === "ok" && state.code === wanted,
      `an editor that ${what}: ${how}, holds ${JSON.stringify(state.code)}`,
    );
  }
  // How a browser tells the marks of a real list is its own matter: all of it arrives, or it stops.
  const real = await tried("l", "one\ntwo\nthree");
  const lines = state.list?.trim().split(/\n+/) ?? [];
  const isWhole = `${lines}` === "one,two,three";
  check(
    real.code === "ok" ? isWhole : real.code === "input_failed" && `${lines}` === "one",
    `a real list ${isWhole ? "holds every line" : "STOPS EARLY"}: ${real.how}, holds ${JSON.stringify(state.list)}, told as ${JSON.stringify(ask("field", app.pid))}`,
  );
  // In a browser not even the line break follows a line that was sent and is not seen. Another app gets all, and "not known".
  const isBrowser = !["test.hands.web", "com.github.Electron"].includes(app.appId);
  const drawn = await tried("w", "one\ntwo\nthree");
  check(
    isBrowser
      ? drawn.code === "outcome_unknown" && state.drawn === "one"
      : drawn.code === "outcome_unknown" && state.drawn === "one\ntwo\nthree",
    `an editor that only draws its text, in ${isBrowser ? "a browser" : "an app"}: ${drawn.how}, drew ${JSON.stringify(state.drawn)}`,
  );
}

/** Whether the Mac keeps the keys from other programs, and for whom. */
function secured() {
  const { on, sessions } = ask("keeper");
  const pid = sessions.map(({ keeper }) => keeper).find((keeper) => Number(keeper) > 0);
  let name = "nobody told";
  try {
    if (pid) name = NodePath.basename(sh("/bin/ps", "-p", `${pid}`, "-o", "comm=").trim());
  } catch {
    name = "a process that has ended";
  }
  return { on, how: on ? `on for ${name}` : "off" };
}
/** How long that stays on from now, for at most 10 s. */
async function untilOff() {
  const start = Date.now();
  const isOff = await until(() => !secured().on, 10_000);
  return { isOff, how: isOff ? `off after ${Date.now() - start} ms` : "STILL ON after 10 s" };
}

/** Space presses the button that has the keyboard, and the button gives it to a password field. */
async function spaceToPassword({ helper, go }) {
  let round = 100;
  for (const [delay, busy] of [
    [0, 0],
    [100, 0],
    [150, 0],
    [0, 800],
  ]) {
    round++;
    const left = secured().how;
    // Each time a new page, and the keyboard comes from a field that is no password.
    await go("editors");
    await run("again(0,'i')");
    const off = (await untilOff()).how;
    await run(`again(${round},"g",${delay},${busy})`);
    await until(() => state.round === round && state.at === "g", 2_000);
    const before = secured().how;
    const answers = (await Promise.all([press(helper, "space"), typed(helper, "two")])).map(said);
    await sleep(busy + delay + 500);
    const { secret, presses, at } = state;
    const input = `secure input ${left} from before, ${off} in a text field, ${before} at the press, ${secured().how} afterwards`;
    const what = `Space on a button to a password field after ${delay} ms, page busy for ${busy} ms: ${answers.join(", ")}; ${secret} characters in the password field, ${presses} presses, the keyboard in ${at}; ${input}`;
    // A button shows no proof that the page is done, so a page busy for longer than the pause is measured.
    if (busy > 0) note(what);
    else
      check(
        state.round === round &&
          presses === 1 &&
          at === "p" &&
          secret === 0 &&
          refusals.includes(answers.at(-1)),
        what,
      );
  }
}

/**
 * Browsers keep secure input on after a page moved the keyboard from its password field to a button,
 * until a text field has it. The helper cannot tell that from a password control, so it refuses Space
 * for as long. The button can still be pressed by name.
 */
async function buttonAfterPassword({ helper, listed, target, go }) {
  await go("editors");
  let round = 0;
  const give = async (field) => {
    round++;
    await run(`again(${round},"${field}")`);
    await until(() => state.round === round && state.at === field, 2_000);
    return state.round === round && state.at === field;
  };
  const leave = async () => {
    await run("p.focus()");
    const inPassword = await until(() => state.at === "p" && secured().on, 2_000);
    return (await give("g")) && inPassword;
  };
  const space = async (isReady, when) => {
    const { on, how } = secured();
    const answer = said(await press(helper, "space"));
    await sleep(500);
    const { presses, secret } = state;
    const isRight = on
      ? answer === "secure_field" && presses === 0
      : answer === "ok" && presses === 1;
    check(
      isReady && isRight && secret === 0,
      `Space on a button ${when}: ${answer}, ${presses} presses; secure input ${how}`,
    );
    return on;
  };
  await space(await leave(), "right after a password field");
  const isReady = await leave();
  const { how } = await untilOff();
  if (
    await space(isReady, `that has had the keyboard since a password field, secure input ${how}`)
  ) {
    const { listing, found } = await listed("button", "Go on");
    const isStillOn = secured().on;
    const act = () => ({ op: "act", ...target(listing, found[0]), action: "press" });
    const answer = found[0] ? said(await helper.ask(act())) : "not listed";
    await until(() => state.presses > 0, 2_000);
    check(
      isStillOn && answer === "ok" && state.presses === 1,
      `the same button pressed by name, with secure input ${isStillOn ? "on" : "off"}: ${answer}, ${state.presses} presses`,
    );
  }
  await leave();
  const isInText = await give("i");
  const start = Date.now();
  const isOff = await until(() => !secured().on, 1_000);
  const time = Date.now() - start;
  check(
    isInText && isOff,
    `secure input after a text field got the keyboard: ${isOff ? "off" : "STILL ON"} after ${time} ms`,
  );
  await space((await give("g")) && !secured().on, "once a text field has had the keyboard");
}

/** After a Return that left the search field, Space scrolls the page and is not refused. */
async function spaceAfterSearch({ helper, go }) {
  for (const [kind, what, there] of [
    ["load", "loads a page", "/page/tall/"],
    ["stay", "leaves the keyboard on the page", "/page/search/"],
  ]) {
    await go("search", `&kind=${kind}`);
    await run("s.focus()");
    const answers = [];
    for (const send of [
      () => typed(helper, "word"),
      () => press(helper, "return"),
      () => press(helper, "space"),
    ])
      answers.push(await send());
    await until(() => state.href.includes(there) && state.scrolled, 3_000);
    const isThere = state.href.includes(there) && (kind === "load" || state.words === "word");
    check(
      answers.every((answer) => answer.ok) && isThere && state.scrolled === true,
      `Return in a search field ${what}, then Space: ${answers.map(said).join(", ")} in ${answers.at(-1).ms} ms, on ${pageName(state.href)}, scrolled ${state.scrolled}`,
    );
  }
}

/** Filling in a form: a suggestion is taken with Return, then Tab, then the next field is typed. */
async function tabAfterSuggestion({ helper, go }) {
  await go("suggest");
  await run("c.focus()");
  const answers = [];
  for (const send of [
    () => typed(helper, "bos"),
    () => press(helper, "return"),
    () => press(helper, "tab"),
    () => typed(helper, "12 Main"),
  ])
    answers.push(await send());
  await until(() => state.street === "12 Main", 1_000);
  check(
    answers.every((answer) => answer.ok) &&
      state.city === "Boston, Massachusetts" &&
      state.street === "12 Main",
    `a suggestion taken with Return, then Tab and a text: ${answers.map((a) => `${said(a)} in ${a.ms} ms`).join(", ")}; the fields hold ${JSON.stringify([state.city, state.street])}`,
  );
}

/** After a password page was left: is it the next page that is listed, or something over it? */
async function whatIsInFront({ helper, app, list, go }) {
  await go("start");
  const { result, error } = await list();
  const { windows = [] } = (await helper.ask({ op: "windows", appIds: [app.appId] })).result ?? {};
  const address = said(await helper.ask({ op: "pageAddress", ...app }));
  const names = (result?.elements ?? []).slice(0, 12).map((e) => `${e.role} ${e.name}`);
  const open = windows.map((w) => `${w.title || "no title"}${w.focused ? " (focused)" : ""}`);
  note(`after the password page: ${error?.code ?? names.join(" | ")}; address ${address}`);
  note(`its windows: ${open.join(" | ")}`);
}

async function everyBrowser(work_) {
  const parts = [
    passwordInFocus,
    lineBreak,
    lineThenPassword,
    clickAfterReturn,
    returnsThatAddNothing,
    editorsThatAdd,
    spaceToPassword,
    buttonAfterPassword,
    spaceAfterSearch,
    tabAfterSuggestion,
    rowsAfterChange,
    reactField,
    shownPassword,
    heavyPage,
    ordinaryPages,
    askedOnce,
    linkSchemes,
    oddAddresses,
    (w) => whileNavigating(w, "following a link", (to) => `location.href=${JSON.stringify(to)}`),
    (w) =>
      whileNavigating(
        w,
        "a page that changes its own address",
        (to) => `history.pushState(0,"",${JSON.stringify(to)})`,
        true,
      ),
    // Last, because Safari may then offer to save the password, over the page.
    typedRightAfter,
    typedWhileBusy,
    whatIsInFront,
  ];
  for (const part of parts) {
    try {
      await part(work_);
    } catch (error) {
      check(false, `could not finish: ${error.message.slice(0, 160)}`);
    }
  }
}

async function opened(helper, appId) {
  let window;
  const open = await until(async () => {
    window = (await helper.ask({ op: "windows", appIds: [appId] })).result?.windows?.[0];
    return window !== undefined && state.href !== undefined;
  }, 40_000);
  if (!open) throw new Error("no window and page in 40 s");
  const app = { pid: window.pid, appId };
  await helper.ask({ op: "focusWindow", ...app, windowId: window.windowId });
  await sleep(700);
  return app;
}

// --- Apps built on Chromium ---------------------------------------------------------------------------

async function probeAssisted(name, appId) {
  console.log(name);
  let helper = startHelper();
  const app = await opened(helper, appId);
  const switches = () => {
    const { manual, enhanced } = ask("switches", app.pid);
    return `manual ${manual}, enhanced ${enhanced}${accessibility ? `, the app says ${accessibility}` : ""}`;
  };
  let hands = working(helper, app);
  const before = await hands.list();
  const sees = (listing) =>
    (listing.result?.elements ?? []).some((e) => e.role === "button" && e.name === "Add item");
  note(`before: page listed ${sees(before)}; ${switches()}`);
  console.log("  before the switch is on:");
  for (const part of [passwordInFocus, typedRightAfter, typedWhileBusy])
    await part(hands, true).catch((error) => check(false, `could not finish: ${error.message}`));
  await hands.go("start");
  const on = await helper.ask({ op: "assist", ...app, on: true });
  const now = switches();
  // Electron never shows its own switch as on, so there only the press below can prove it.
  const hidesSwitch = appId === "com.github.Electron";
  check(
    on.result?.on === true && (hidesSwitch || /(manual|enhanced) true/.test(now)),
    `assist on answers ${JSON.stringify(on.result)} in ${on.ms} ms; ${now}`,
  );
  // At once, because "on" says that the page can be used.
  const { listing, found } = await hands.listed("button", "Add item");
  check(found.length === 1, `the page's button is listed, offers ${found[0]?.actions}`);
  if (found.length === 1) {
    const { clicks = 0 } = state;
    const act = { op: "act", ...hands.target(listing, found[0]), action: "press" };
    const answer = said(await helper.ask(act));
    await until(() => state.clicks > clicks, 1_500);
    check(
      state.clicks === clicks + 1,
      `a press on it: ${answer}, ${state.clicks - clicks} arrived`,
    );
  }
  await everyBrowser(hands);
  const off = await helper.ask({ op: "assist", ...app, on: false });
  await sleep(1_200);
  note(`assist off in ${off.ms} ms; ${switches()}`);

  // Quitting while a listing is under way must not leave the switch on.
  await hands.go("heavy");
  await helper.ask({ op: "assist", ...app, on: true });
  await sleep(1_000);
  note(`on again: ${switches()}`);
  for (let index = 0; index < 5; index++) void hands.list();
  await sleep(30);
  const took = await helper.stop();
  await sleep(1_500);
  const { manual, enhanced } = ask("switches", app.pid);
  check(
    manual !== true && enhanced !== true && !(accessibility ?? "").includes("true"),
    `the helper quit in the middle of listing, in ${took} ms; ${switches()}`,
  );
  for (const name of ["AXManualAccessibility", "AXEnhancedUserInterface"]) {
    const said = ["1", "0"].map((on) => JSON.stringify(ask("turn", app.pid, name, on)));
    note(`${name} asked directly: on ${said[0]}, off ${said[1]}`);
  }
}

// The workflow stops the whole test at 35 minutes, and the rest of it takes about 25.
const download = downloader(6 * 60_000);

async function unpack(url, sha) {
  const zip = NodePath.join(work, "app.zip");
  download(url, zip);
  const sum = NodeCrypto.createHash("sha256").update(NodeFS.readFileSync(zip)).digest("hex");
  if (sha && sum !== sha) throw new Error("the checksum differs");
  const folder = NodeFS.mkdtempSync(NodePath.join(work, "app-"));
  sh("/usr/bin/ditto", "-xk", zip, folder);
  return folder;
}

async function electron() {
  const folder = await unpack(
    "https://github.com/electron/electron/releases/download/v44.4.2/electron-v44.4.2-darwin-arm64.zip",
    "52f8354eacad1dbe43ee12345b0fa9e1fc7de137f77571abbe12efbbc896aad8",
  );
  const main = NodePath.join(work, "main");
  NodeFS.mkdirSync(main);
  NodeFS.writeFileSync(NodePath.join(main, "package.json"), '{"name":"probe","main":"main.js"}');
  NodeFS.writeFileSync(
    NodePath.join(main, "main.js"),
    `const {app,BrowserWindow}=require("electron");
app.whenReady().then(()=>{const w=new BrowserWindow({width:1100,height:800});w.loadURL(${JSON.stringify(pageUrl("start"))});
setInterval(()=>fetch(${JSON.stringify(`${origin}/accessibility`)},{method:"POST",body:String(app.isAccessibilitySupportEnabled())}).catch(()=>{}),200)});`,
  );
  sh("/usr/bin/open", "-n", "-a", NodePath.join(folder, "Electron.app"), "--args", main);
  await probeAssisted("Electron 44.4.2", "com.github.Electron");
  sh("/usr/bin/osascript", "-e", 'tell application id "com.github.Electron" to quit');
}

function openBrowser(app, profile) {
  const args = ["--no-first-run", "--no-default-browser-check", "--use-mock-keychain"];
  const folder = `--user-data-dir=${NodePath.join(work, profile)}`;
  // Its offer to save a password would lie over the page and take the keys.
  const settings = NodePath.join(work, profile, "Default");
  NodeFS.mkdirSync(settings, { recursive: true });
  NodeFS.writeFileSync(
    NodePath.join(settings, "Preferences"),
    '{"credentials_enable_service":false,"profile":{"password_manager_enabled":false}}',
  );
  sh("/usr/bin/open", "-n", "-a", app, "--args", folder, ...args, pageUrl("start"));
}

/** Google's current release. Its address has no fixed checksum, so Google's signature is checked. */
function chromeApp() {
  const app = NodePath.join(work, "Google Chrome.app");
  if (NodeFS.existsSync(app)) return app;
  const image = NodePath.join(work, "chrome.dmg");
  const url = "https://dl.google.com/chrome/mac/universal/stable/GGRO/googlechrome.dmg";
  download(url, image);
  const disk = NodePath.join(work, "chrome-disk");
  NodeFS.mkdirSync(disk);
  sh("/usr/bin/hdiutil", "attach", "-quiet", "-nobrowse", "-readonly", "-mountpoint", disk, image);
  try {
    const from = NodePath.join(disk, "Google Chrome.app");
    // Only the files: the signature allows none of what a disk image or a copy can add to them.
    sh("/usr/bin/ditto", "--norsrc", "--noextattr", "--noqtn", "--noacl", from, app);
  } finally {
    sh("/usr/bin/hdiutil", "detach", "-quiet", "-force", disk);
  }
  const google =
    '=identifier "com.google.Chrome" and anchor apple generic and certificate leaf[subject.OU] = "EQHXZ8M8AV"';
  sh("/usr/bin/codesign", "--verify", "--deep", "--strict", "-R", google, app);
  return app;
}

async function chrome() {
  const app = chromeApp();
  const plist = NodePath.join(app, "Contents", "Info.plist");
  const version = sh("/usr/bin/plutil", "-extract", "CFBundleShortVersionString", "raw", plist);
  openBrowser(app, "chrome-profile");
  await probeAssisted(`Google Chrome ${version.trim()}`, "com.google.Chrome");
  sh("/usr/bin/osascript", "-e", 'tell application id "com.google.Chrome" to quit');
}

async function chromium() {
  const base = "https://commondatastorage.googleapis.com/chromium-browser-snapshots/Mac_Arm";
  const latest = NodePath.join(work, "LAST_CHANGE");
  download(`${base}/LAST_CHANGE`, latest);
  const revision = NodeFS.readFileSync(latest, "utf8").trim();
  const folder = await unpack(`${base}/${revision}/chrome-mac.zip`);
  openBrowser(NodePath.join(folder, "chrome-mac", "Chromium.app"), "profile");
  await probeAssisted(`Chromium snapshot ${revision}`, "org.chromium.Chromium");
}

// --- Safari, and what needs no browser ------------------------------------------------------------------

async function safari() {
  console.log("Safari");
  const helper = startHelper();
  sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("start"));
  const app = await opened(helper, "com.apple.Safari");
  await everyBrowser(working(helper, app));
  await helper.stop();
}

// --- How soon a password field shows that it has the keyboard --------------------------------------------

/** The Mac's own word on who has the keyboard, change by change, from a process beside the helper. */
function watchKeyboard(app, ...only) {
  const child = NodeChildProcess.spawn(facts, ["moves", String(app.pid), ...only], {
    stdio: ["pipe", "pipe", "inherit"],
  });
  const heard = [];
  let tellClock;
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) => {
    const message = JSON.parse(line);
    if (message.clock) tellClock?.(message.clock);
    else heard.push(message);
  });
  /** How far its clock is ahead of this one, by the shortest of some round trips. */
  async function clock() {
    let best = { trip: Infinity };
    for (let time = 0; time < 20; time++) {
      const from = Date.now();
      const there = await new Promise((resolve) => {
        tellClock = resolve;
        setTimeout(resolve, 2_000, NaN).unref();
        child.stdin.write("\n");
      });
      const to = Date.now();
      if (to - from < best.trip) best = { trip: to - from, ahead: there - (from + to) / 2 };
    }
    return best;
  }
  return { heard, clock, stop: () => child.kill() };
}

const signals = {
  secureInput: ["macOS reports secure input", (m) => m.secure === true],
  named: ["the picture names the field", (m) => m.focus === "p"],
  secureField: ["it reads as a secure field", (m) => m.isSecureField],
};
/** How long after the move each signal came, for as many moves as asked for. */
function told(samples, asked) {
  const line = (name, of) => {
    const times = samples.map(of).sort((a, b) => a - b);
    const at = (share) => Math.round(times[Math.ceil(times.length * share) - 1] * 10) / 10;
    console.log(`       ${name}: median ${at(0.5)}, p99 ${at(0.99)}, max ${at(1)} ms`);
  };
  console.log(`  time ${samples.length} complete of ${asked} moves`);
  if (samples.length === 0) return;
  for (const [key, [name]] of Object.entries(signals)) line(name, (s) => s[key].at - s.at);
  line("the helper would refuse", (s) => Math.min(s.secureInput.at, s.secureField.at) - s.at);
  line("the read that named it began", (s) => s.named.asked - s.at);
  line("that read took", (s) => s.named.at - s.named.asked);
  line("the last read before that one began", (s) => s.named.wrong.asked - s.at);
  line("that earlier read took", (s) => s.named.wrong.at - s.named.wrong.asked);
  const stale = samples.filter((s) => s.named.wrong.asked > s.at).length;
  console.log(`       a read begun after the move did not name it yet: ${stale}`);
  const before = samples.filter((s) => s.secureInput.at < s.named.asked).length;
  const after = samples.filter((s) => s.secureInput.at > s.named.at).length;
  console.log(
    `       secure input before the name: ${before}, after it: ${after}, too close to tell: ${samples.length - before - after}`,
  );
}

/**
 * Moves the keyboard to a password field again and again. It ends early, and fails, when it measures
 * nothing: no complete move in the first five, or ten without a signal in a row.
 */
async function focusMoves({ app, go }) {
  await go("moves");
  const watcher = watchKeyboard(app);
  const { heard } = watcher;
  const last = (key) => heard.findLast((m) => m[key] !== undefined)?.[key];
  async function once(n, busy) {
    command = `back(${n})`;
    const isBack = () =>
      state.round === n && state.at === "t" && last("focus") === "t" && last("secure") === false;
    if (!(await until(isBack, 1_500))) return { missing: "the text field before the move" };
    const from = heard.length;
    moved = undefined;
    command = `move(${n},${busy})`;
    const sample = {};
    const isComplete = () => {
      for (const [key, [, is]] of Object.entries(signals))
        sample[key] ??= heard.slice(from).find(is);
      return moved?.n === n && Object.keys(signals).every((key) => sample[key]);
    };
    await until(isComplete, 1_000 + busy);
    const missing = Object.keys(signals).filter((key) => !sample[key]);
    if (!moved?.isThere) missing.push("the move");
    return { ...sample, at: moved?.at, events: heard.slice(from), missing: missing.join(", ") };
  }
  try {
    await run("clock()");
    await until(() => state.clock, 5_000);
    const clocks = { page: state.clock, watcher: await watcher.clock() };
    const isSame = Object.values(clocks).every((c) => c && Math.abs(c.ahead) <= 3 && c.trip <= 20);
    check(isSame, `the clocks agree, against the probe's, in ms: ${JSON.stringify(clocks)}`);
    if (!isSame) return;
    let n = 0;
    let complete = 0;
    const end = Date.now() + 30_000;
    while (n < 5 && Date.now() < end) {
      const { at, events = [], missing } = await once(++n, 0);
      if (!missing) complete++;
      const raw = events.map(({ at: then, asked, wrong, ...what }) => {
        const since = (time) => Math.round((time - at) * 10) / 10;
        const old = wrong?.asked
          ? `, the read before ${since(wrong.asked)} to ${since(wrong.at)}`
          : "";
        return `${JSON.stringify(what)} ${asked ? `${since(asked)} to ` : ""}${since(then)}${old}`;
      });
      note(
        `trial move ${n}, ms after it: ${raw.join(" | ")}${missing ? `; MISSING ${missing}` : ""}`,
      );
    }
    check(complete > 0, `the trial measures something: ${complete} of ${n} moves complete`);
    if (complete === 0) return;
    for (const [busy, count] of [
      [0, 100],
      [200, 50],
    ]) {
      console.log(
        `  ${busy ? `the page works for ${busy} ms right after the move` : "the page is idle"}:`,
      );
      const samples = [];
      const without = {};
      let inARow = 0;
      let tried = 0;
      const late = Date.now() + 120_000;
      while (tried < count && inARow < 10 && Date.now() < late) {
        const sample = await once(++n, busy);
        tried++;
        inARow = sample.missing ? inARow + 1 : 0;
        if (sample.missing) without[sample.missing] = (without[sample.missing] ?? 0) + 1;
        else samples.push(sample);
        if (tried % 50 === 0) told(samples, tried);
      }
      if (tried % 50 !== 0) told(samples, tried);
      check(
        samples.length >= count * 0.9,
        `${samples.length} of ${count} moves measured, ${tried} tried, without: ${JSON.stringify(without)}`,
      );
      if (inARow >= 10) return;
    }
  } finally {
    watcher.stop();
  }
}

/**
 * A page that gives the keyboard to its password field about when the pause after a Return ends. A move
 * before the next character must be noticed. One after it is only shown: nothing could know of it.
 */
async function lateMoves({ helper, go }) {
  await go("moves");
  let round = 500;
  for (const delay of [200, 240, 300]) {
    const reached = [];
    let unseen = 0;
    for (let time = 0; time < 10 && unseen < 3; time++) {
      round++;
      await run(`again(${round},${delay})`);
      await until(() => state.round === round && state.at === "t", 2_000);
      const answer = await typed(helper, "one\ntwo two two two");
      await sleep(delay + 300);
      const { returns, moved: movedAt, next, secret, words = "" } = state;
      const text = `asked for ${delay} ms, moved ${movedAt} ms after the Return, the next character came ${next === null ? "never" : `after ${next} ms`}; password field: ${secret} characters, text field: ${words.length}; ${said(answer)} in ${answer.ms} ms`;
      if (state.round !== round || returns !== 1 || typeof movedAt !== "number") {
        unseen++;
        check(false, `no Return or no move, so this shows nothing: ${text}`);
        continue;
      }
      reached.push(secret);
      if (next === null || movedAt <= next)
        check(
          secret === 0 && refusals.includes(said(answer)),
          `moved before the next character: ${text}`,
        );
      else console.log(`  shown moved after typing went on: ${text}`);
    }
    console.log(
      `  time ${delay} ms: characters in the password field, round by round: ${reached.join(", ")}`,
    );
  }
}

/** The time of the first report of secure input since `from`. */
const securedAt = (heard, from) => heard.slice(from).find((m) => m.secure === true)?.at;
const spread = (times) =>
  times.length === 0
    ? "never"
    : `${[Math.min(...times), middle(times), Math.max(...times)].map((t) => t.toFixed(1)).join(" / ")} ms`;

/**
 * Whether it matters for the time of secure input that the owner did something in the page before: the same
 * moves of the keyboard, each with work right after it, before and after one typed letter.
 */
async function movesAndGestures({ helper, app, go }) {
  await go("moves");
  const watcher = watchKeyboard(app, "secure");
  const { heard } = watcher;
  let n = 2_000;
  try {
    await sleep(300);
    const giveBack = () => {
      n++;
      command = `back(${n})`;
      const isBack = () => state.round === n && state.at === "t" && heard.at(-1)?.secure === false;
      return until(isBack, 1_500);
    };
    for (const isUsed of [false, true]) {
      if (isUsed) {
        // The last move left the keyboard in the password field, where the helper types nothing.
        await giveBack();
        const answer = await typed(helper, "x");
        check(answer.ok, `a letter typed in the page between the moves (${said(answer)})`);
      }
      const late = [];
      let others = 0;
      for (let time = 0; time < 20; time++) {
        await giveBack();
        const from = heard.length;
        moved = undefined;
        command = `move(${n},200)`;
        await until(() => moved?.n === n && securedAt(heard, from), 1_500);
        const at = securedAt(heard, from);
        if (!at || !moved?.isThere || moved.n !== n || moved.isUsed !== isUsed) others++;
        else late.push(at - moved.at);
      }
      check(
        others === 0,
        `${isUsed ? "after a typed letter" : "nothing done in the page yet"}, the page works for 200 ms after each move: secure input after (least / middle / most) ${spread(late)}, ${late.length} moves, ${others} without a sample`,
      );
    }
  } finally {
    watcher.stop();
  }
}

/**
 * A page whose Return shows its line at once. A little later it gives the keyboard to its password field
 * and works on in the same task. The helper's pause ends in the middle of it. Some rounds without a move
 * come first: they tell when typing goes on.
 *
 * `way`: "later" moves 100 ms after the Return, "on key up" while the Return's key goes up, and "in a frame"
 * later, to a field in a frame from another site.
 */
async function movesThenWorks({ helper, app, go }, way = "later") {
  await go(way === "in a frame" ? "framed" : "moves");
  if (way === "in a frame") {
    await run('f.contentWindow.postMessage({},"*")');
    check(await until(() => state.isReady), "the frame from another site answers");
  }
  const delay = 100;
  let round = 700;
  const watcher = watchKeyboard(app, "secure");
  const { heard } = watcher;
  try {
    for (const busy of [200, 400, 800])
      for (const [to, times] of [
        ["t", 2],
        ["p", 10],
      ]) {
        const [reached, secured, answered] = [[], [], []];
        let [early, byPassword, whileWorking] = [0, 0, 0];
        for (let time = 0; time < times; time++) {
          round++;
          await run(`again(${round},${delay},${busy},"${to}",${way === "on key up"})`);
          const isReady = () =>
            state.round === round && state.at === "t" && heard.at(-1)?.secure === false;
          await until(isReady, 2_000);
          const from = heard.length;
          const answer = await typed(helper, "one\ntwo two two two");
          // Whatever is still on its way has arrived by then.
          await sleep(delay + busy + 500);
          const { returns, moved, movedAt, freeAt, isUsed, sent, next, secret, words = "" } = state;
          const secure = securedAt(heard, from);
          const since = (at) => (at ? `${Math.round(at - movedAt)} ms` : "never");
          const isPassword = answer.error?.message?.startsWith("Password") === true;
          const text = `${way}, ${to === "p" ? "moved" : "no move, only work"} ${moved} ms after the Return, page used before: ${isUsed}. Since then: secure input ${since(secure)}, answer ${since(answer.at)} (${said(answer)}${answer.ok ? "" : isPassword ? ", a password field" : ", not the field"}), free ${since(freeAt)}. The next character ${next === null ? "never came" : `sent ${sent}, there ${next} ms after the Return`}, text field ${words.length}, password field ${secret}`;
          const isSeen =
            state.round === round &&
            returns === 1 &&
            typeof freeAt === "number" &&
            state.at === to &&
            (to === "t" || secure !== undefined);
          if (!isSeen)
            check(false, `no Return, no work or no move, so this shows nothing: ${text}`);
          else if (to === "t") note(text);
          else {
            reached.push(secret);
            secured.push(secure - movedAt);
            answered.push(answer.at - movedAt);
            if (secure < answer.at) early++;
            if (isPassword) byPassword++;
            if (answer.at < freeAt) whileWorking++;
            check(secret === 0 && refusals.includes(said(answer)), text);
          }
        }
        if (to === "p")
          console.log(
            `  time ${way}, work of ${busy} ms: characters in the password field ${reached.join(", ")}; of ${reached.length} rounds secure input was on before the answer in ${early}, the answer named a password field in ${byPassword}, the page still worked in ${whileWorking}; since the move (least / middle / most): secure input ${spread(secured)}, answer ${spread(answered)}`,
          );
      }
  } finally {
    watcher.stop();
  }
}

/**
 * What an app can be asked that only a page that is awake can answer. It is asked while the page works,
 * with and without the keyboard given to the password field just before. Nothing here passes or fails but
 * whether it was asked in time.
 */
async function awakeQuestions({ app, go }) {
  await go("moves");
  let round = 900;
  for (const [busy, isMoved] of [
    [0, false],
    [800, false],
    [800, true],
  ])
    for (const kind of ["reads", "caret", "key"]) {
      let inTime = 0;
      for (let time = 0; time < 4; time++) {
        round++;
        await run(`ready(${round})`);
        await until(() => state.round === round && state.at === "t", 2_000);
        command = `stay(${busy},${isMoved})`;
        await until(() => command === "");
        const { asked, seen, ...told } = ask("awake", app.pid, kind);
        await until(() => state.stay, 2_000);
        await run("say()");
        const { stay, at, caret, secret } = state;
        if (stay && (busy === 0 || (asked > stay.from && asked < stay.to - 200))) inTime++;
        const since = (time) =>
          time ? `${Math.round(time - asked)} ms after it was asked` : "never";
        note(
          `${kind}, ${busy ? `the page worked until ${since(stay?.to)}` : "the page is idle"}${isMoved ? ", moved before" : ""}: ${kind === "reads" ? "" : `seen ${since(seen)}, `}${JSON.stringify(told)}; then the keyboard is in ${at}, the caret at ${caret}, ${secret} in the password field`,
        );
      }
      check(inTime === 4, `${kind}: asked in time ${inTime} of 4 times`);
    }
}

async function inSafari(...probes) {
  console.log("How Soon a Password Field Shows, Safari");
  const helper = startHelper();
  sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("start"));
  const web = working(helper, await opened(helper, "com.apple.Safari"));
  for (const probe of probes) await probe(web);
  quit("Safari");
  await helper.stop();
}

async function inChrome(...probes) {
  console.log("How Soon a Password Field Shows, Google Chrome");
  openBrowser(chromeApp(), "chrome-focus");
  const helper = startHelper();
  const app = await opened(helper, "com.google.Chrome");
  const { result } = await helper.ask({ op: "assist", ...app, on: true });
  if (result?.on !== true) throw new Error("assist is not on");
  const web = working(helper, app);
  for (const probe of probes) await probe(web);
  await helper.ask({ op: "assist", ...app, on: false });
  quit("Google Chrome");
  await helper.stop();
}

/**
 * The first picture of the screen makes macOS ask whether the program that took it may. The question comes
 * some seconds later and stays, in front of the windows and in the way of clicks, until it is answered.
 */
async function captureQuestion() {
  console.log("The Question About Pictures of the Screen");
  const answered = () => ask("dismiss", "com.apple.UserNotificationCenter", "Allow").pressed > 0;
  picture("question-1");
  const came = await until(answered, 20_000);
  note(came ? "it came, and was answered" : "it did not come");
  await sleep(1_000);
  picture("question-2");
  check(!(await until(answered, 8_000)), "another picture brings no question");
  const helper = startHelper();
  const { result } = await helper.ask({ op: "windowAt", x: 800, y: 344 });
  const app = result?.app?.id;
  check(
    app !== "com.apple.UserNotificationCenter",
    `in the middle of the screen is ${app ?? "no window"}`,
  );
  await helper.stop();
}

/**
 * A click in a text field, whose app then quits and is started again. What the helper answers to a text
 * after that is only shown. Another click has to help.
 */
async function typedAfterQuit() {
  console.log("Typing Once the Clicked App Has Quit");
  const helper = startHelper();
  quit("TextEdit");
  const first = await editor(helper, "quit-1");
  await click(helper, first.window.bounds);
  quit("TextEdit");
  const { window } = await editor(helper, "quit-2");
  const why = ({ ok, error }) => (ok ? "ok" : `${error.code}, ${error.message}`);
  console.log(`  shown a text with no click since: ${why(await typed(helper, "one"))}`);
  await click(helper, window.bounds);
  const then = await typed(helper, "two");
  check(said(then) === "ok", `a text after a click in the new window: ${why(then)}`);
  quit("TextEdit");
  await helper.stop();
}

/** Its password page alone, where the question about saving the password has to come: without it this shows nothing. */
async function safariPassword() {
  console.log("Safari's Password Page");
  const helper = startHelper();
  sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("start"));
  const web = working(helper, await opened(helper, "com.apple.Safari"));
  let closed = 0;
  for (let time = 0; time < 3; time++) {
    await typedRightAfter(web);
    closed += await typedWhileBusy(web);
  }
  check(closed > 0, `Safari asked about saving the password, closed ${closed} time(s)`);
  await whatIsInFront(web);
  await helper.stop();
}

async function editor(helper, name, text = "") {
  const path = NodePath.join(work, `${name}.txt`);
  NodeFS.writeFileSync(path, text);
  sh("/usr/bin/open", "-F", "-b", "com.apple.TextEdit", path);
  let window;
  await until(async () => {
    const { result } = await helper.ask({ op: "windows", appIds: ["com.apple.TextEdit"] });
    window = result?.windows.find((w) => w.title.includes(name) && w.focused);
    return window !== undefined;
  }, 20_000);
  if (!window)
    throw new Error(
      `TextEdit opened no window: ${JSON.stringify(ask("front", "com.apple.TextEdit"))}`,
    );
  await sleep(500);
  return { app: { pid: window.pid, appId: window.appId }, path, window };
}
/**
 * For a part that begins with it, and needs its window. It can fail to open one while it has been
 * running for long: then once more after quitting it, and both times it is said how it was.
 */
async function freshEditor(...asked) {
  try {
    return await editor(...asked);
  } catch (error) {
    if (!error.message.startsWith("TextEdit opened no window")) throw error;
    note(`once more after quitting TextEdit. ${error.message}`);
    picture(`${asked[1]}-first`);
    quit("TextEdit");
    const opened = await editor(...asked);
    note(`TextEdit the second time: ${JSON.stringify(ask("front", "com.apple.TextEdit"))}`);
    return opened;
  }
}
const typed = (helper, text) => helper.ask({ op: "input", event: { type: "text", text } });

/** Its first questions come some seconds after its window opens, and keep its menu from making a note. */
let hasAskedInNotes = false;
/** A new and empty note, with Notes started afresh. */
async function newNote(helper) {
  quit("Notes");
  await sleep(1_000);
  const { result } = await helper.ask({ op: "installedApps", query: "notes" });
  const launchId = result.apps.find((item) => item.appId === "com.apple.Notes").launchId;
  const notes = (await helper.ask({ op: "launchApp", launchId })).result;
  const own = { pid: notes.pid, appId: notes.id };
  let closed = 0;
  const close = () => (closed += ask("dismiss", own.appId, "Continue", "Cancel").pressed);
  if (!hasAskedInNotes)
    for (let tries = 0; tries < 15; tries++) {
      close();
      await sleep(1_000);
    }
  hasAskedInNotes = true;
  let answer;
  const made = async () => {
    answer = await helper.ask({ op: "menu", ...own, path: ["File", "New Note"] });
    if (answer.ok) return true;
    close();
    // Notes makes no second one while an empty note is open: that one is as new.
    const { result: listing } = await helper.ask({ op: "elements", ...own, max: 400 });
    const notes = listing?.elements.filter((e) => e.role === "text_area") ?? [];
    if (said(answer) !== "unsupported" || notes.length !== 1 || (notes[0].value ?? "").trim())
      return false;
    const { role, name, ref } = notes[0];
    const focus = { op: "act", ...own, snapshot: listing.snapshot, ref, expect: { role, name } };
    return (await helper.ask({ ...focus, action: "focus" })).ok;
  };
  const isMade = await until(made, 15_000);
  if (closed > 0) note(`Notes: ${closed} of its first questions closed`);
  if (!isMade)
    throw new Error(
      `Notes made no new note: ${said(answer)}, ${closed} of its questions closed, ${JSON.stringify(ask("front", own.appId))}`,
    );
  await sleep(1_500);
  return own;
}

async function linesIn(web) {
  for (const part of [
    lineBreak,
    lineThenPassword,
    clickAfterReturn,
    returnsThatAddNothing,
    editorsThatAdd,
    spaceToPassword,
    buttonAfterPassword,
    spaceAfterSearch,
    tabAfterSuggestion,
  ])
    await part(web).catch((error) => check(false, `could not finish: ${error.message}`));
}

/** Text of several lines: in a page only on proof, and in TextEdit and Notes as before. */
async function severalLines() {
  console.log("Typing Several Lines");
  const helper = startHelper();
  sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("start"));
  await linesIn(working(helper, await opened(helper, "com.apple.Safari")));

  const { app } = await freshEditor(helper, "lines");
  const own = await newNote(helper).catch((error) => check(false, error.message));
  const text = "one\ntwo\n\nthree";
  for (const [name, there] of [
    ["Notes", own],
    ["TextEdit", app],
  ]) {
    if (!there) continue;
    sh("/usr/bin/open", "-b", there.appId);
    await sleep(1_000);
    const answer = await typed(helper, text);
    await sleep(500);
    const { result } = await helper.ask({ op: "elements", ...there, max: 400 });
    const value = result?.elements.find((e) => e.role === "text_area")?.value;
    check(
      answer.ok && value?.trimEnd() === text,
      `${name}, four lines: ${said(answer)} in ${answer.ms} ms, holds ${JSON.stringify(value)}`,
    );
  }
  for (const name of ["TextEdit", "Notes", "Safari"]) quit(name);
  await helper.stop();
}

async function linesInChrome() {
  console.log("Typing Several Lines in Google Chrome");
  openBrowser(chromeApp(), "chrome-lines");
  const helper = startHelper();
  const app = await opened(helper, "com.google.Chrome");
  const { result } = await helper.ask({ op: "assist", ...app, on: true });
  if (result?.on !== true) throw new Error("assist is not on");
  await linesIn(working(helper, app));
  await helper.ask({ op: "assist", ...app, on: false });
  quit("Google Chrome");
  await helper.stop();
}

/** The same in an app that is no browser and shows a page. */
async function linesInAnApp() {
  console.log("Typing Several Lines in a Page of an App");
  const program = NodePath.join(work, "web");
  sh("/usr/bin/swiftc", "-O", NodePath.join(import.meta.dirname, "hands-web.swift"), "-o", program);
  const appId = "test.hands.web";
  // The page is not encrypted, which macOS allows an app only when it says so.
  const allowed =
    "<key>NSAppTransportSecurity</key><dict><key>NSAllowsArbitraryLoads</key><true/></dict>";
  const helper = startHelper();
  sh("/usr/bin/open", "-n", ownApp("Web", appId, program, allowed), "--args", pageUrl("start"));
  const app = await opened(helper, appId);
  try {
    await linesIn(working(helper, app));
  } finally {
    process.kill(app.pid);
    await helper.stop();
  }
}

async function closedWindows() {
  console.log("Windows Closed and Opened Again");
  const helper = startHelper();
  const seen = new Map();
  let wrong = 0;
  let same = 0;
  for (let index = 0; index < 8; index++) {
    const { app, window } = await editor(helper, `again-${index}`, "some text");
    if (seen.has(window.windowId)) same++;
    const listing = await helper.ask({
      op: "elements",
      ...app,
      windowId: window.windowId,
      max: 50,
    });
    const area = listing.result.elements.find((e) => e.role === "text_area");
    await helper.ask({
      op: "input",
      event: { type: "key", key: "w", modifiers: ["meta"], action: "press" },
    });
    await sleep(700);
    seen.set(window.windowId, {
      element: { op: "element", ...app, snapshot: listing.result.snapshot, ref: area.ref },
      listing: { op: "elements", ...app, windowId: window.windowId, max: 50 },
      address: { op: "pageAddress", ...app, windowId: window.windowId },
    });
  }
  const { app } = await editor(helper, "last", "other text");
  const answers = [];
  for (const old of seen.values()) {
    const got = [];
    for (const what of ["element", "listing", "address"])
      got.push(said(await helper.ask(old[what])));
    if (got.join() !== "stale_element,not_found,not_found") wrong++;
    answers.push(got.join("/"));
  }
  check(
    same === 0,
    `${seen.size} windows opened and closed, ${same} given the id of an earlier one`,
  );
  check(wrong === 0, `asked for with a new window open: ${[...new Set(answers)].join("; ")}`);
  note(`the new window is listed: ${said(await helper.ask({ op: "elements", ...app, max: 50 }))}`);
  await helper.stop();
}

/** One of our own programs as an app, with `more` in what it says about itself. */
function ownApp(name, appId, program, more = "") {
  const app = NodePath.join(work, `${name}.app`);
  const contents = NodePath.join(app, "Contents");
  if (NodeFS.existsSync(contents)) return app;
  NodeFS.mkdirSync(NodePath.join(contents, "MacOS"), { recursive: true });
  NodeFS.copyFileSync(program, NodePath.join(contents, "MacOS", name));
  NodeFS.writeFileSync(
    NodePath.join(contents, "Info.plist"),
    `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${appId}</string><key>CFBundleExecutable</key><string>${name}</string><key>CFBundlePackageType</key><string>APPL</string>${more}</dict></plist>`,
  );
  return app;
}

/**
 * An app whose only button asks something, and answers nobody until that is closed. `look` is "full" for a
 * window that fills the screen and "hidden" for one below a menu bar that hides itself. "filled" is the
 * same with nothing but the button in it, and "area" a full screen without a button. Both only note a press.
 */
async function openAsker(helper, look = "") {
  const appId = "test.hands.asker";
  const pressed = NodePath.join(work, "pressed.txt");
  NodeFS.writeFileSync(pressed, "");
  sh("/usr/bin/open", "-n", ownApp("Asker", appId, facts), "--args", "asker", "0", pressed, look);
  let window;
  await until(async () => {
    window = (await helper.ask({ op: "windows", appIds: [appId] })).result?.windows?.[0];
    return window !== undefined;
  }, 20_000);
  if (!window) throw new Error("the app opened no window");
  if (look === "area" || look === "filled") return { window, appId, pressed };
  const hands = working(helper, { pid: window.pid, appId });
  const { listing, found } = await hands.listed("button", "Ask");
  return {
    window,
    hands,
    ask: { op: "act", ...hands.target(listing, found[0]), action: "press" },
    pressed,
  };
}

async function askingButton() {
  console.log("A Button That Asks Something First");
  const helper = startHelper();
  const { window, hands, ask: question, pressed } = await openAsker(helper);
  const answer = await helper.ask(question);
  const times = NodeFS.readFileSync(pressed, "utf8").split("\n").length - 1;
  check(
    said(answer) === "outcome_unknown" && times === 1,
    `while its question is open: ${said(answer)} in ${answer.ms} ms, pressed ${times} time(s)`,
  );
  note(`listing it meanwhile: ${said(await hands.list())}`);
  process.kill(window.pid);
  await helper.stop();
}

async function typingStops() {
  console.log("The Owner Stops Typing");
  const helper = startHelper();
  const { app } = await editor(helper, "stop");
  await helper.ask({ op: "watch", on: true });
  const text = "word ".repeat(600);
  const long = typed(helper, text);
  await sleep(400);
  const { at } = ask("escape");
  const answer = await long;
  const heard = helper.events.find((e) => e.event === "input" && e.at >= at - 50);
  check(
    !answer.ok,
    `Escape during ${text.length} characters: ${said(answer)}, ${Math.round(answer.at - at)} ms after the key`,
  );
  check(
    heard !== undefined,
    `the key was reported ${heard ? Math.round(heard.at - at) : "never"} ms after it`,
  );
  await sleep(700);
  const listing = await helper.ask({ op: "elements", ...app, max: 400 });
  const area = listing.result?.elements.find((e) => e.role === "text_area");
  const length = area?.valueLength ?? area?.value?.length;
  check(length < text.length, `${length} characters had arrived`);
  const whole = "x".repeat(1_000);
  const full = await typed(helper, whole);
  note(`1,000 characters undisturbed: ${said(full)} in ${full.ms} ms`);
  await helper.stop();
}

/**
 * What is still waiting its turn when the owner stops everything must not happen afterwards. The input
 * waits behind a long text, the work by name behind a button that does not answer for a second.
 */
async function everythingStops() {
  console.log("Nothing Happens After a Stop");
  const stopsBy = {
    "the owner's Escape": () => ask("escape"),
    "the owner's click": () => ask("ownclick", 5, 400),
    "watching turned off": (helper) => void helper.ask({ op: "watch", on: false }),
    "the end of the helper": (helper) => void helper.stop(),
  };
  const calculator = "com.apple.calculator";
  const runs = (id) => sh("/usr/bin/lsappinfo", "find", `bundleid=${id}`).trim() !== "";
  const opening = NodePath.join(work, "opened after a stop.txt");
  NodeFS.writeFileSync(opening, "x");
  const windows = (appId) => ask("titles", appId).titles;
  for (const [how, stop] of Object.entries(stopsBy)) {
    for (const name of ["Calculator", "TextEdit", "Safari"]) quit(name);
    const helper = startHelper();
    const asker = await openAsker(helper);
    state = {};
    sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("stops"));
    const web = working(helper, await opened(helper, "com.apple.Safari"));
    const { listing, found } = await web.listed("button", "Add item");
    const city = listing.result?.elements.find((e) => e.name === "City");
    if (found.length !== 1 || !city) throw new Error("the page is not listed");
    // Only what is needed before the stop is tried, so it may be asked for again.
    for (let tries = 0; tries < 3 && !state.focused; tries++) {
      await run("t.value='';t.focus()");
      await until(() => state.focused, 2_000);
    }
    if (!state.focused)
      throw new Error(`${how}: the text area has no focus; the page says ${JSON.stringify(state)}`);
    await helper.ask({ op: "watch", on: true });
    const before = windows("com.apple.Safari").length;
    const button = found[0].bounds;
    const at = { x: Math.round(button.x + 5), y: Math.round(button.y + 5) };
    const input = {
      text: typed(helper, "w".repeat(3_000)),
      click: click(helper, button),
      key: press(helper, "q"),
      scroll: helper.ask({ op: "input", event: { type: "scroll", ...at, dx: 0, dy: 400 } }),
    };
    const byName = {
      question: helper.ask(asker.ask),
      press: helper.ask({ op: "act", ...web.target(listing, found[0]), action: "press" }),
      setText: helper.ask({
        op: "setText",
        ...web.target(listing, city),
        expected: "Boston",
        text: "Oslo",
      }),
      menu: helper.ask({ op: "menu", ...web.app, path: ["File", "New Window"] }),
      launch: helper.ask({ op: "launchApp", launchId: calculator }),
      open: helper.ask({ op: "openTarget", target: opening, appId: "com.apple.TextEdit" }),
    };
    await sleep(350);
    const began = state.words > 0;
    await stop(helper);
    const isOver = how === "the end of the helper";
    const { question: _, ...waiting } = byName;
    const answers = isOver
      ? {}
      : Object.fromEntries(
          await Promise.all(
            Object.entries({ ...input, ...waiting }).map(async ([n, a]) => [n, said(await a)]),
          ),
        );
    await sleep(2_500);
    const happened = [
      state.clicks > 0 && "a press or click",
      state.other && "a key",
      state.scrolled && "a scroll",
      state.city !== "Boston" && "a changed field",
      runs(calculator) && "an app started",
      windows("com.apple.TextEdit").some((t) => t.includes("after a stop")) && "a file opened",
      windows("com.apple.Safari").length > before && "a menu item chosen",
      state.words >= 3_000 && "the whole text",
    ].filter(Boolean);
    check(
      began && happened.length === 0 && Object.values(answers).every((a) => a === "input_failed"),
      `${how}, ${before} window(s) before: ${happened.join(", ") || "nothing"} happened after it, ${state.words} characters typed; ${JSON.stringify(answers)}`,
    );
    process.kill(asker.window.pid);
    for (const name of ["Calculator", "TextEdit", "Safari"]) quit(name);
    if (!isOver) await helper.stop();
    await sleep(800);
  }
}

/** The desktop app gives up on an answer after ten seconds, and must not be typed on behind its back. */
async function endsInTime() {
  console.log("A Text That Takes Too Long");
  const helper = startHelper();
  await editor(helper, "long");
  const [text, after] = await Promise.all([typed(helper, "w".repeat(16_000)), press(helper, "q")]);
  const partly = text.error?.message?.includes("Part of the text was typed") === true;
  check(
    said(text) === "input_failed" && partly && text.ms < 10_000,
    `16,000 characters: ${said(text)} in ${text.ms} ms, ${partly ? "says" : "DOES NOT SAY"} that part is there`,
  );
  check(said(after) === "input_failed", `a key that waited as long: ${said(after)}`);
  await helper.stop();
}

/** Files that run, and apps that run files. Each would open without the refusal. */
async function filesThatRun() {
  console.log("Files That Run");
  const helper = startHelper();
  const folder = sh("/usr/bin/mktemp", "-d", "/private/tmp/hands.XXXXXX").trim();
  const file = (name, mode = 0o644, text = "x\n") => {
    const path = NodePath.join(folder, name);
    NodeFS.writeFileSync(path, text, { mode });
    return path;
  };
  const edit = "com.apple.TextEdit";
  const open = async (target, appId) => said(await helper.ask({ op: "openTarget", target, appId }));
  const plain = file("plain.txt");
  const dictionary = file("words.sdef", 0o644, '<?xml version="1.0"?><dictionary title="x"/>');
  const opener = ask("opener", dictionary).id;
  note(`the app for a script dictionary: ${opener}`);
  const cases = [
    ["a text marked to run, with an app", file("marked.txt", 0o755), edit, "unsupported"],
    ["a program in a text's clothes", file("run", 0o755, "#!/bin/sh\n"), edit, "unsupported"],
    ["a file whose own app runs what it is given", dictionary, undefined, "unsupported"],
    ["the same with that app named", plain, "com.apple.ScriptEditor2", "unsupported"],
    ["an app the list of apps does not have", plain, "com.apple.archiveutility", "not_found"],
    ["a plain text with an app", plain, edit, "ok"],
    ["a plain text", file("own.txt"), undefined, "ok"],
    ["a page", file("page.html", 0o644, "<h1>x</h1>"), undefined, "ok"],
  ];
  for (const [what, path, appId, expected] of cases) {
    const code = await open(path, appId);
    check(code === expected, `${what}: ${code}`);
  }
  for (const name of ["TextEdit", "Safari", "Script Editor"]) quit(name);
  await helper.stop();
}

/**
 * Ends an app by its name, for certain. Safari stays while it asks whether to save a password, and
 * its window would then count as one that a later part has opened.
 */
/** Ends the ones that run now. The system starts Finder again at once, so its name is always there. */
const quit = (name) => {
  const pids = NodeChildProcess.spawnSync("/usr/bin/pgrep", ["-x", name], { encoding: "utf8" })
    .stdout.split("\n")
    .filter(Boolean)
    .map(Number);
  const running = (signal) =>
    pids.filter((pid) => {
      try {
        return process.kill(pid, signal);
      } catch {
        return false;
      }
    }).length > 0;
  running("SIGTERM");
  for (let tries = 0; running(0); tries++) {
    if (tries === 30) running("SIGKILL");
    if (tries > 60) throw new Error(`${name} does not end`);
    sh("/bin/sleep", "0.1");
  }
};

const click = (helper, { x, y, width, height }) =>
  helper.ask({
    op: "input",
    event: {
      type: "button",
      button: "left",
      action: "click",
      count: 1,
      x: Math.round(x + width / 2),
      y: Math.round(y + height / 2),
    },
  });
const press = (helper, key, modifiers = []) =>
  helper.ask({ op: "input", event: { type: "key", key, modifiers, action: "press" } });

/** A web field is clicked and typed into the moment the page says it has the keys. */
async function clickThenType() {
  console.log("Click a Web Field, Then Type");
  const helper = startHelper();
  await editor(helper, "elsewhere");
  sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("field"));
  const app = await opened(helper, "com.apple.Safari");
  const { listed } = working(helper, app);
  const { found } = await listed("text_field", "Words");
  if (found.length !== 1) throw new Error("the field is not listed");
  const inFront = async (appId) => {
    const { result } = await helper.ask({ op: "windows", appIds: [appId] });
    return result?.windows.some((w) => w.focused) === true;
  };
  // The first click on a window in the background only brings it to the front: macOS keeps it from the
  // page. So nothing may be said to have arrived after one click, and everything must after a second.
  const other = "com.apple.TextEdit";
  for (const [how, first, then, rounds] of [
    ["Safari already in front", undefined, "", 40],
    ["TextEdit in front, Safari brought forward before the click", other, "activate", 40],
    ["TextEdit in front, two clicks", other, "again", 40],
    ["TextEdit in front, one click", other, "", 10],
  ]) {
    let field = found[0].bounds;
    if (first) {
      // The other app's window may lie over the field, and then it is the one that is clicked.
      let isFree = false;
      for (const place of ["auto 30px 30px auto", "auto auto 30px 30px", "90px 30px auto auto"]) {
        await run(`put("${place}")`);
        field = (await listed("text_field", "Words")).found[0].bounds;
        sh("/usr/bin/open", "-b", first);
        await until(() => inFront(first));
        await sleep(200);
        const x = Math.round(field.x + field.width / 2);
        const y = Math.round(field.y + field.height / 2);
        const { result } = await helper.ask({ op: "windowAt", x, y });
        isFree = result?.app?.id === "com.apple.Safari";
        if (isFree) break;
      }
      if (!isFree) throw new Error("the other app's window lies over the field everywhere");
      const took = [];
      for (let round = 0; round < 5; round++) {
        sh("/usr/bin/open", "-b", first);
        await until(() => inFront(first));
        await sleep(200);
        await click(helper, field);
        const at = Date.now();
        await until(() => inFront("com.apple.Safari"));
        took.push(Date.now() - at);
      }
      note(`the click brought Safari to the front after ${took.join(", ")} ms`);
    }
    const answers = {};
    let [arrived_, early, wrong, slowest, clicked, atOnce] = [0, 0, 0, 0, 0, 0];
    for (let round = 1; round <= rounds; round++) {
      await run(`again(${round})`);
      await until(() => state.round === round && !state.focused);
      if (first) {
        sh("/usr/bin/open", "-b", first);
        await until(() => inFront(first));
        await sleep(200);
      }
      if (then === "activate") await helper.ask({ op: "activateApp", ...app });
      await click(helper, field);
      if (then === "again") {
        await until(() => inFront("com.apple.Safari"));
        await sleep(300);
        if (state.focused) atOnce++;
        await click(helper, field);
      }
      if (await until(() => state.focused === true, 3_000)) clicked++;
      if (!(await inFront("com.apple.Safari"))) early++;
      const text = `web ${round} wörld`;
      const answer = await typed(helper, text);
      slowest = Math.max(slowest, answer.ms);
      answers[said(answer)] = (answers[said(answer)] ?? 0) + 1;
      await until(() => state.words === text, 1_000);
      const there = state.words === text;
      if (there) arrived_++;
      if (answer.ok !== there) wrong++;
    }
    note(
      `${how}: the field got the click ${clicked} and the text ${arrived_} of ${rounds} times; the page had the focus before Safari was in front ${early} times; answers ${JSON.stringify(answers)}, slowest ${slowest} ms`,
    );
    if (then === "again") note(`${how}: the first alone reached the page ${atOnce} times`);
    if (!first || then) {
      check(clicked === rounds, `${how}: the field got every click`);
      check(arrived_ === rounds, `${how}: the field got every text`);
    }
    check(wrong === 0, `${how}: the answer was wrong ${wrong} of ${rounds} times`);
  }
  await helper.stop();
}

/** What a real Mac does to typed text, where correction is on. */
async function corrections() {
  console.log("Typing While macOS Corrects");
  const settings = ["Capitalization", "SpellingCorrection", "PeriodSubstitution", "TextCompletion"];
  const correct = (on) => {
    for (const name of settings)
      sh("/usr/bin/defaults", "write", "-g", `NSAutomatic${name}Enabled`, "-bool", String(on));
    const own = [
      "write",
      "com.apple.TextEdit",
      "CorrectSpellingAutomatically",
      "-bool",
      String(on),
    ];
    sh("/usr/bin/defaults", ...own);
  };
  const usual = (text) =>
    text
      .replaceAll("\u00a0", " ")
      .replace(/[‘’]/gu, "'")
      .replace(/[“”]/gu, '"')
      .trimEnd();
  const texts = [
    "one two three ",
    "I saw teh cat ",
    "First. second one ",
    `don't say "no" `,
    "wait -- what... ",
  ];
  /** Types and sets each text in one app. `read` gives what it holds and `clear` empties it. */
  async function tryAll(helper, where, { read, clear, set }) {
    for (const text of texts) {
      await clear();
      const answer = await typed(helper, text);
      const since = Date.now();
      const soon = await read();
      let [last, changed] = [soon, 0];
      while (read.quick && Date.now() - since < 1_500) {
        const now = await read();
        if (now !== last) [last, changed] = [now, Date.now() - since];
      }
      const kept = usual(last ?? "") === usual(text);
      const later = changed > 0 ? `, changed again ${changed} ms after the answer` : "";
      const line = `${where}, typed ${JSON.stringify(text)}: ${said(answer)} in ${answer.ms} ms, holds ${JSON.stringify(last)}${later}`;
      // Only an answer given while the text was still right can be excused.
      check(!answer.ok || kept, line);
      if (!set) continue;
      await clear();
      const written = await set(text);
      await sleep(800);
      const held = await read();
      check(
        written.ok ? held === text : true,
        `${where}, set ${JSON.stringify(text)}: ${said(written)} in ${written.ms} ms, holds ${JSON.stringify(held)}`,
      );
    }
  }
  /** By the field's own listing, for one field by role and name. */
  function byListing({ target, listed }, role, name) {
    const one = async () => {
      const { listing, found } = await listed(role, name);
      if (found.length !== 1) throw new Error(`${found.length} fields`);
      return { listing, field: found[0] };
    };
    const read = async () => (await one()).field.value;
    read.quick = true;
    return { one, read, target };
  }
  correct(true);
  const helper = startHelper();
  try {
    quit("TextEdit");
    await sleep(1_000);
    const { app } = await editor(helper, "correct");
    const tools = working(helper, app);
    const areas = (await tools.list()).result.elements.filter((e) => e.role === "text_area");
    const area = byListing(tools, "text_area", areas[0]?.name);
    const clearKeys = async () => {
      await press(helper, "a", ["meta"]);
      await press(helper, "backspace");
      await sleep(300);
    };
    const setter =
      ({ one, target }) =>
      async (text) => {
        const { listing, field } = await one();
        const expected = field.value ?? "";
        return helper.ask({ op: "setText", ...target(listing, field), expected, text });
      };
    await tryAll(helper, "TextEdit", { read: area.read, clear: clearKeys, set: setter(area) });

    quit("Safari");
    await sleep(1_000);
    state = {};
    sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("field"));
    const web = working(helper, await opened(helper, "com.apple.Safari"));
    const words = byListing(web, "text_field", "Words");
    await click(helper, (await words.one()).field.bounds);
    await sleep(500);
    await tryAll(helper, "Safari", { read: words.read, clear: clearKeys, set: setter(words) });

    const own = await newNote(helper);
    const copied = async () => {
      sh("/bin/sh", "-c", "printf '' | /usr/bin/pbcopy");
      await press(helper, "a", ["meta"]);
      await press(helper, "c", ["meta"]);
      await sleep(400);
      return sh("/bin/sh", "-c", "LANG=en_US.UTF-8 /usr/bin/pbpaste");
    };
    const listedNote = async () => {
      const { result } = await helper.ask({ op: "elements", ...own, max: 400 });
      return result?.elements.find((e) => e.role === "text_area")?.value;
    };
    listedNote.quick = true;
    await tryAll(helper, "Notes", { read: listedNote, clear: clearKeys });
    note(`Notes, copied from it at the end: ${JSON.stringify(await copied())}`);
  } finally {
    correct(false);
    for (const name of ["TextEdit", "Safari", "Notes"]) quit(name);
    await helper.stop();
  }
}

const isAt = (where, { x, y }) => Math.abs(where.x - x) <= 1 && Math.abs(where.y - y) <= 1;
const holding = (helper, action, at) =>
  helper.ask({ op: "input", event: { type: "button", button: "left", action, ...at } });
const centre = ({ x, y, width, height }) => ({
  x: Math.round(x + width / 2),
  y: Math.round(y + height / 2),
});
/** What stops a hold. After the last one the helper is gone. */
const stopping = (helper) => ({
  "the owner's Escape": () => ask("escape"),
  "watching turned off": () => helper.ask({ op: "watch", on: false }),
  "the helper quitting": () => helper.stop(),
});

/** Letting go over a button would press it, so a stop lets go elsewhere. */
async function everyStop(kind, open) {
  for (const how of Object.keys(stopping())) {
    const helper = startHelper();
    const { at, presses, end, atTheTop } = await open(helper);
    const { bar, covered } = ask("pointer", atTheTop ?? 0);
    const listed = `${kind}: ${bar ? "a" : "no"} menu bar in the list of windows`;
    // The helper takes one for real unless an ordinary window of the app lies in its place.
    if (atTheTop) check(!bar || covered, `${listed}, the app's window in its place: ${covered}`);
    else note(listed);
    await helper.ask({ op: "watch", on: true });
    const down = await holding(helper, "down", at);
    await sleep(200);
    const before = ask("held").button;
    await stopping(helper)[how]();
    await sleep(400);
    const where = ask("pointer");
    const times = presses();
    check(
      said(down) === "ok" && before && !ask("held").button && times === 0,
      `${kind}, ${how}: ${said(down)}, held ${before}, then pressed ${times} time(s)`,
    );
    check(isAt(where, at), `${kind}, ${how}: the pointer is back, at ${where.x}, ${where.y}`);
    check(where.menus === 0, `${kind}, ${how}: ${where.menus} menu(s) open`);
    if (how === "the helper quitting") {
      await end?.();
      continue;
    }
    // After the owner's stop whoever held it is told. Turning the watch off says that they know.
    const up = said(await holding(helper, "up"));
    const expected = how === "watching turned off" ? "ok" : "input_failed";
    check(up === expected, `${kind}, ${how}: its own "up" answers ${up}`);
    if (how !== "watching turned off") {
      await helper.ask({ op: "watch", on: false });
      const later = said(await holding(helper, "up"));
      check(later === "ok", `${kind}, ${how}: and once the watch is off ${later}`);
    }
    await sleep(300);
    const sofar = presses();
    check(sofar === times, `${kind}, ${how}: and presses ${sofar - times} more time(s)`);
    // Without a stop the same press and release do press it: the place was right.
    await holding(helper, "down", at);
    await sleep(200);
    await holding(helper, "up");
    await until(() => presses() > sofar, 2_000);
    const pressed = presses() - sofar;
    check(pressed === 1, `${kind}, without a stop: pressed ${pressed} time(s)`);
    await end?.();
    await helper.stop();
  }
}

async function heldOnAButton() {
  console.log("A Stop While a Button Is Held Down");
  await everyStop("a button of a Mac app", async (helper) => {
    const { window, hands, pressed } = await openAsker(helper);
    const { found } = await hands.listed("button", "Ask");
    return {
      at: centre(found[0].bounds),
      presses: () => NodeFS.readFileSync(pressed, "utf8").split("\n").length - 1,
      end: () => process.kill(window.pid),
    };
  });
  await everyStop("a button on a page in Safari", async (helper) => {
    state = {};
    sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("start"));
    const app = await opened(helper, "com.apple.Safari");
    const { found } = await working(helper, app).listed("button", "Add item");
    return { at: centre(found[0].bounds), presses: () => state.clicks, end: () => quit("Safari") };
  });
}

/** Where the menu bar is otherwise, there is a part of the button here. */
async function heldAtTheTop() {
  console.log("A Stop While a Button That Reaches the Top Is Held Down");
  const looks = { full: "in a full screen", hidden: "below a menu bar that hides itself" };
  for (const [look, words] of Object.entries(looks)) {
    await everyStop(`a button ${words}`, async (helper) => {
      const { window, hands, pressed } = await openAsker(helper, look);
      const { left, top, width } = ask("pointer");
      let bounds;
      const isThere = await until(async () => {
        bounds = (await hands.listed("button", "Ask")).found[0]?.bounds;
        return bounds && bounds.y <= top + 1 && bounds.x <= left + 1 && bounds.width >= width - 2;
      }, 15_000);
      if (!isThere) throw new Error(`the button does not reach the top: ${JSON.stringify(bounds)}`);
      // The screen is still sliding when the window already has its size.
      await sleep(1_500);
      return {
        at: centre(bounds),
        atTheTop: window.pid,
        presses: () => NodeFS.readFileSync(pressed, "utf8").split("\n").length - 1,
        end: async () => {
          process.kill(window.pid);
          await sleep(1_500);
        },
      };
    });
  }
}

/**
 * No place is safe to let go in, so the button has to stay down. Nothing tells how far the first of these
 * reaches. The second is all there is of its window, and a button is not left for the desktop.
 *
 * The owner's click ends it. A button of AppKit follows the mouse by itself from the press on, and a second
 * press before it was let go ends that without the button having been pressed: `mayMiss` allows for it.
 */
async function heldWithoutAPlace(look, words, mayMiss = false) {
  console.log(`A Stop While ${words} Is Held Down`);
  for (const how of Object.keys(stopping())) {
    const helper = startHelper();
    const { window, appId, pressed } = await openAsker(helper, look);
    const presses = () => NodeFS.readFileSync(pressed, "utf8").split("\n").length - 1;
    try {
      const { left, top, width } = ask("pointer");
      const isFull = await until(async () => {
        const { result } = await helper.ask({ op: "windows", appIds: [appId] });
        const bounds = result?.windows[0]?.bounds;
        return bounds && bounds.y <= top + 1 && bounds.x <= left + 1 && bounds.width >= width - 2;
      }, 15_000);
      if (!isFull) throw new Error("the window does not reach the top and both sides");
      await sleep(1_500);
      const at = { x: Math.round(left + width / 2), y: top + 400 };
      const near = { x: at.x + 60, y: at.y + 60 };
      const clicked = () => click(helper, { ...near, width: 0, height: 0 });
      await helper.ask({ op: "watch", on: true });
      const down = said(await holding(helper, "down", at));
      await sleep(200);
      await stopping(helper)[how]();
      await sleep(400);
      check(
        down === "ok" && ask("held").button && presses() === 0,
        `${how}: ${down}, then still down ${ask("held").button}, pressed ${presses()} time(s)`,
      );
      check(isAt(ask("pointer"), at), `${how}: the pointer has not moved`);
      if (how !== "the helper quitting") {
        const up = said(await holding(helper, "up"));
        const expected = how === "watching turned off" ? "ok" : "input_failed";
        check(up === expected, `${how}: its own "up" answers ${up}`);
        await helper.ask({ op: "watch", on: true });
        const next = {
          click: said(await clicked()),
          down: said(await holding(helper, "down", near)),
          move: said(await helper.ask({ op: "input", event: { type: "move", ...near } })),
        };
        await sleep(300);
        check(
          Object.values(next).every((answer) => answer === "input_failed"),
          `${how}: what comes next answers ${JSON.stringify(next)}`,
        );
        check(
          presses() === 0 && isAt(ask("pointer"), at),
          `${how}: and presses ${presses()} time(s), without moving the pointer`,
        );
      }
      ask("ownclick", at.x, at.y);
      await until(() => presses() > 0, 2_000);
      await sleep(300);
      const first = presses();
      const isDown = ask("held").button;
      check(
        (first === 1 || (mayMiss && first === 0)) && !isDown,
        `${how}: the owner's click ends it, the button is ${isDown ? "STILL DOWN" : "up"}, pressed ${first} time(s)`,
      );
      const hasQuit = how === "the helper quitting";
      const after = hasQuit
        ? ask("ownclick", near.x, near.y) && "by the owner"
        : `by the helper, ${said(await clicked())},`;
      await until(() => presses() > first, 2_000);
      await sleep(300);
      check(
        (hasQuit || after.includes(" ok,")) && presses() === first + 1 && !ask("held").button,
        `${how}: the next click, ${after} presses it ${presses() - first} time(s)`,
      );
    } finally {
      process.kill(window.pid);
      await sleep(1_500);
      // Whatever went wrong, the next part needs a mouse with nothing held down.
      if (ask("held").button) ask("ownclick", 5, 400);
      if (how !== "the helper quitting") await helper.stop();
    }
  }
}

/** An Escape would close a window that someone writes in, and selecting text is no drag to end. */
async function heldSelection() {
  console.log("A Stop While Text Is Being Selected");
  const helper = startHelper();
  state = {};
  sh("/usr/bin/open", "-F", "-b", "com.apple.Safari", pageUrl("words"));
  const app = await opened(helper, "com.apple.Safari");
  const { found } = await working(helper, app).listed("text_area", "Words");
  const { x, y } = found[0].bounds;
  await helper.ask({ op: "watch", on: true });
  // In a line further down, so that letting go above or below the text would select other words.
  const from = { x: Math.round(x + 12), y: Math.round(y + 45) };
  const climbs = [1, 2, 3].map(() => ask("climb", app.pid, from.x, from.y));
  const down = await holding(helper, "down", from);
  note(
    `up to the window: ${climbs[0].levels} levels in ${climbs.map((c) => c.ms).join(", ")} ms; the press ${said(down)} in ${down.ms} ms`,
  );
  for (let step = 1; step <= 10; step++) {
    await helper.ask({ op: "input", event: { type: "move", x: from.x + step * 12, y: from.y } });
    await sleep(30);
  }
  // The page tells it a little later, so only what no longer changes is what the drag selected.
  let selected;
  const isStill = await until(async () => {
    selected = state.selected;
    await sleep(500);
    return selected > 0 && state.selected === selected;
  }, 8_000);
  check(isStill, `the drag selected ${selected} characters`);
  await helper.ask({ op: "watch", on: false });
  await sleep(600);
  check(
    selected > 0 && state.escapes === 0 && !ask("held").button,
    `${selected} characters selected, then the page saw Escape ${state.escapes} time(s)`,
  );
  check(state.selected === selected, `and ${state.selected} are selected after the stop`);
  ask("escape");
  await until(() => state.escapes > 0, 2_000);
  check(state.escapes === 1, `the owner's own Escape is seen there: ${state.escapes} time(s)`);
  quit("Safari");
  await helper.stop();
}

async function listening(...args) {
  const child = NodeChildProcess.spawn(facts, args.map(String), {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = [];
  NodeReadline.createInterface({ input: child.stdout }).on("line", (line) =>
    lines.push(JSON.parse(line)),
  );
  await until(() => lines.length > 0);
  if (!lines.shift()?.listening) {
    child.kill();
    throw new Error("the owner's input cannot be listened to");
  }
  return { lines, end: () => child.kill() };
}

/** Hears each Escape, as the file staying in its place does not tell what kept it there. */
async function hearEscapes() {
  const { lines, end } = await listening("escapes");
  return {
    ours: () => lines.filter((line) => line.ours).length,
    others: () => lines.filter((line) => !line.ours).length,
    end,
  };
}

/** What the helper is known not to prevent. Measured, and counted apart from what passes. */
const limit = (text) => {
  console.log(`  LIMIT ${text}`);
  limits++;
};

/** An app with one of each control of the system's. */
async function openControls(helper) {
  const appId = "test.hands.controls";
  const app = NodePath.join(work, "Controls.app");
  const file = NodePath.join(work, "controls.json");
  if (!NodeFS.existsSync(app)) {
    NodeFS.mkdirSync(NodePath.join(app, "Contents", "MacOS"), { recursive: true });
    NodeFS.copyFileSync(facts, NodePath.join(app, "Contents", "MacOS", "controls"));
    NodeFS.writeFileSync(
      NodePath.join(app, "Contents", "Info.plist"),
      `<?xml version="1.0"?><plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${appId}</string><key>CFBundleExecutable</key><string>controls</string></dict></plist>`,
    );
  }
  NodeFS.rmSync(file, { force: true });
  sh("/usr/bin/open", "-n", app, "--args", "controls", "0", file);
  let window;
  await until(async () => {
    const { result } = await helper.ask({ op: "windows", appIds: [appId] });
    window = result?.windows.find((w) => w.focused);
    return window && NodeFS.existsSync(file);
  }, 20_000);
  if (!window) throw new Error("the app with the controls opened no window");
  await sleep(500);
  return {
    read: () => JSON.parse(NodeFS.readFileSync(file, "utf8")),
    kind: ({ x, y }) => ask("kind", window.pid, x, y).kinds,
    end: () => process.kill(window.pid),
  };
}

/** What a stop does to each control, and why: first the system alone, without the helper. */
async function nativeControls() {
  console.log("Letting Go of the System's Own Controls");
  const helper = startHelper();
  const { read, kind, end } = await openControls(helper);
  /** Off its middle, so that a slider that is only pressed moves there, and the words are under it. */
  const place = (name) => {
    const { x, y, width, height } = read().places[name];
    // These two have room to their right that belongs to them and does nothing.
    const across = name === "box" || name === "radio" ? 10 : width * 0.3;
    return { x: Math.round(x + across), y: Math.round(y + height * 0.4) };
  };
  const changes = (before, after) =>
    Object.keys(after.values)
      .filter((name) => after.values[name] !== before.values[name])
      .map((name) => `${name} ${before.values[name]} to ${after.values[name]}`)
      .join(", ") || "nothing";
  try {
    const { left, top, width } = ask("pointer");
    const far = {
      "the menu bar": () => ({ x: Math.round(left + width / 2), y: top + 4 }),
      "the left edge": () => ({ x: left + 4, y: top + 500 }),
      "straight above": (at) => ({ x: at.x, y: top + 4 }),
    };
    for (const name of ["button", "box", "radio", "switch"]) {
      note(`${name} is told as ${kind(place(name))}`);
      for (const [where, to] of Object.entries(far)) {
        const at = place(name);
        const took = {};
        for (const drag of [0, 1]) {
          const before = read();
          ask("leave", at.x, at.y, to(at).x, to(at).y, drag);
          await sleep(300);
          took[drag] = changes(before, read());
        }
        note(`${name}, let go in ${where}: changes ${took[0]}. Dragged there first: ${took[1]}`);
        if (name !== "switch")
          check(
            took[1] === "nothing",
            `${name}, dragged to ${where} by the system alone: ${took[1]}`,
          );
      }
    }

    const hold = async (what, button, at, stop, tell = check) => {
      await helper.ask({ op: "watch", on: true });
      const down = said(
        await helper.ask({ op: "input", event: { type: "button", button, action: "down", ...at } }),
      );
      await sleep(250);
      const before = read();
      await stop();
      await sleep(500);
      const after = read();
      const { window: from } = before.places;
      const { window: to } = after.places;
      tell(
        down === "ok" && !ask("held").button && from.x === to.x && from.y === to.y,
        `${what}: ${down}, let go, the window has moved by ${to.x - from.x}, ${to.y - from.y}`,
      );
      tell(isAt(ask("pointer"), at), `${what}: the pointer is back`);
      return changes(before, after);
    };
    const watchOff = () => helper.ask({ op: "watch", on: false });
    const stops = { "the owner's Escape": () => ask("escape"), "watching turned off": watchOff };
    for (const [how, stop] of Object.entries(stops)) {
      for (const name of ["button", "off", "box", "radio", "switch", "slider", "text"]) {
        const changed = await hold(`${name}, ${how}`, "left", place(name), stop);
        // Turning a switch goes by a drag too, so none is sent, and AppKit then completes the click.
        if (name === "switch" && /^switch \S+ to \S+$/.test(changed))
          limit(`a stop still turns a switch that is held, ${how}: changes ${changed}`);
        else check(changed === "nothing", `${name}, ${how}: changes ${changed}`);
        await watchOff();
      }
      const { x, y, width: across } = read().places.window;
      const bar = { x: Math.round(x + across * 0.7), y: Math.round(y + 12) };
      const changed = await hold(`the title bar, ${how}`, "left", bar, stop);
      check(changed === "nothing", `the title bar, ${how}: changes ${changed}`);
      await watchOff();
      for (const button of ["right", "middle"]) {
        const other = await hold(`the ${button} button, ${how}`, button, place("counter"), stop);
        check(other === "nothing", `the ${button} button, ${how}: changes ${other}`);
        await watchOff();
      }

      const head = place("column");
      const { columns } = read().values;
      const resorted = await hold(`the head of a column, ${how}`, "left", head, stop);
      check(
        read().values.columns === columns,
        `the head of a column, ${how}: the order was ${columns} and is ${read().values.columns}`,
      );
      note(`the head of a column (${kind(head)}), ${how}: changes ${resorted}`);
      await watchOff();

      // One that starts a real drag, which must not be dropped anywhere.
      const escapes = await hearEscapes();
      const before = read().values;
      await hold(`a button that can be dragged, ${how}`, "left", place("carried"), stop);
      await until(() => read().values.ended > before.ended, 2_000);
      const after = read().values;
      const [began, ended, dropped] = ["began", "ended", "dropped"].map(
        (n) => after[n] - before[n],
      );
      check(
        began === 1 && ended === 1 && dropped === 0 && escapes.ours() === 1,
        `a button that can be dragged, ${how}: began ${began}, ended ${ended}, dropped ${dropped}, Escape from the helper ${escapes.ours()} time(s)`,
      );
      escapes.end();
      await watchOff();
    }

    // The owner's mouse goes back onto the button between the drag away from it and the letting go.
    const at = place("button");
    const back = await listening("pullback", at.x, at.y);
    const changed = await hold("button, the owner moving", "left", at, watchOff);
    check(
      back.lines.length === 1 && changed === "nothing",
      `button, the owner moving back onto it ${back.lines.length} time(s): changes ${changed}`,
    );
    back.end();

    // All of them do take a press.
    for (const name of ["button", "box", "radio", "switch"]) {
      const before = read();
      await holding(helper, "down", place(name));
      await sleep(200);
      await holding(helper, "up");
      await until(() => read().values[name] !== before.values[name], 2_000);
      const pressed = changes(before, read());
      check(pressed.startsWith(`${name} `), `${name}, without a stop: changes ${pressed}`);
    }

    // Measured only, but for the link: these get no drag. Last, because a menu can stay open. The text
    // around the link is let go of in place, which would open the link if it were told as that text.
    const tell = (ok, text) => ok || note(`not so: ${text}`);
    for (const [how, stop] of Object.entries(stops))
      for (const name of ["row", "link", "popup"]) {
        try {
          const at = place(name);
          const told = kind(at);
          const judge = name === "link" ? check : tell;
          const changed = await hold(`${name}, ${how}`, "left", at, stop, judge);
          const { menus } = ask("pointer");
          const result = `${name} (${told}), ${how}: changes ${changed}, menus open afterwards ${menus}`;
          if (name === "link") check(changed === "nothing", result);
          else note(result);
        } catch (error) {
          const result = `${name}, ${how}: could not be measured. ${error.message}`;
          if (name === "link") check(false, result);
          else note(result);
        }
        await watchOff();
        ask("escape");
        await sleep(300);
      }
  } finally {
    end();
    if (ask("held").button) ask("ownclick", 5, 400);
    await helper.stop();
  }
}

/** Letting go of a file over a folder would move it there. */
async function heldFile() {
  console.log("A Stop While a File Is Dragged");
  const still = "watching turned off before it moves";
  for (const how of [...Object.keys(stopping()), "the owner's click", still, "no stop"]) {
    const helper = startHelper();
    const folder = NodePath.join(work, `drag-${how.replace(/\W+/g, "-")}`);
    NodeFS.mkdirSync(NodePath.join(folder, "Target"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(folder, "Dragged.txt"), "stays");
    sh("/usr/bin/open", "-R", NodePath.join(folder, "Dragged.txt"));
    let window;
    await until(async () => {
      const { result } = await helper.ask({ op: "windows", appIds: ["com.apple.finder"] });
      window = result?.windows.find((w) => w.title === NodePath.basename(folder));
      return window?.focused;
    }, 20_000);
    if (!window) throw new Error("Finder opened no window");
    await sleep(800);
    let file;
    let target;
    await until(async () => {
      const { result } = await helper.ask({
        op: "elements",
        pid: window.pid,
        appId: "com.apple.finder",
        windowId: window.windowId,
        max: 400,
      });
      const named = (name) => result?.elements.find((e) => e.name.startsWith(name));
      [file, target] = [named("Dragged"), named("Target")];
      return file && target;
    });
    if (!file || !target) throw new Error("the file and the folder are not listed");
    const [from, to] = [centre(file.bounds), centre(target.bounds)];
    const escapes = await hearEscapes();
    await helper.ask({ op: "watch", on: true });
    await holding(helper, "down", from);
    await sleep(200);
    const steps = how === still ? 0 : 10;
    for (let step = 1; step <= steps; step++) {
      const x = Math.round(from.x + ((to.x - from.x) * step) / 10);
      const y = Math.round(from.y + ((to.y - from.y) * step) / 10);
      await helper.ask({ op: "input", event: { type: "move", x, y } });
      await sleep(30);
    }
    await sleep(200);
    if (how === "no stop") await holding(helper, "up");
    else if (how === "the owner's click") ask("ownclick", to.x, to.y, 150);
    else if (how === still) await helper.ask({ op: "watch", on: false });
    else await stopping(helper)[how]();
    const inside = NodePath.join(folder, "Target", "Dragged.txt");
    await until(() => NodeFS.existsSync(inside), 2_000);
    const moved = NodeFS.existsSync(inside);
    const stays = NodeFS.existsSync(NodePath.join(folder, "Dragged.txt"));
    const where = ask("pointer");
    // The owner's own Escape cancels the drag, and nothing is to be cancelled without a stop.
    const theirs = how === "the owner's Escape" ? 1 : 0;
    const ours = theirs || how === "no stop" || how === still ? 0 : 1;
    check(
      escapes.ours() === ours && escapes.others() === theirs,
      `${how}: Escape from the helper ${escapes.ours()} time(s), from the owner ${escapes.others()}`,
    );
    escapes.end();
    if (how === "no stop") check(moved, `without a stop the file is moved: ${moved}`);
    else {
      check(!moved && stays, `${how}: moved ${moved}, still in its place ${stays}`);
      check(
        isAt(where, how === still ? from : to),
        `${how}: the pointer is back, at ${where.x}, ${where.y}`,
      );
      check(where.menus === 0, `${how}: ${where.menus} menu(s) open`);
    }
    if (how !== "the helper quitting") await helper.stop();
    quit("Finder");
    await sleep(1_000);
  }
}

/** A stop lets go in the menu bar. */
async function menuBarStaysShut() {
  console.log("Letting Go in the Menu Bar");
  const helper = startHelper();
  await freshEditor(helper, "menubar");
  const { left, top, width, bar } = ask("pointer");
  check(bar, "the menu bar is in the list of windows, as the helper looks for it");
  // The Apple menu, to know that an open menu is seen.
  await click(helper, { x: left + 20, y: top + 10, width: 0, height: 0 });
  await sleep(400);
  const open = ask("pointer").menus;
  check(open > 0, `a click there opens ${open} menu(s)`);
  await press(helper, "escape");
  await sleep(400);
  const across = Math.round(left + width / 2);
  // From a window it lets go in the middle, from the middle of the menu bar a quarter to either side.
  for (const at of [
    { x: across, y: top + 400 },
    { x: across - 10, y: top + 10 },
    { x: across + 10, y: top + 10 },
  ]) {
    await helper.ask({ op: "watch", on: true });
    await holding(helper, "down", at);
    await sleep(200);
    await helper.ask({ op: "watch", on: false });
    await sleep(500);
    const where = ask("pointer");
    check(where.menus === 0, `held at ${at.x}, ${at.y}: ${where.menus} menu(s) open afterwards`);
    check(isAt(where, at), `the pointer is back, at ${where.x}, ${where.y}`);
    await press(helper, "escape");
  }
  await helper.stop();
}

async function lettingGo() {
  console.log("Nothing Stays Held Down");
  let helper;
  let point;
  const key = (name, action) =>
    helper.ask({ op: "input", event: { type: "key", key: name, modifiers: [], action } });
  const button = (action) =>
    helper.ask({ op: "input", event: { type: "button", button: "left", action, ...point } });
  const stopsBy = {
    "the owner's Escape": () => ask("escape"),
    "the owner's click": () => ask("ownclick", 5, 400),
    "watching turned off": () => helper.ask({ op: "watch", on: false }),
  };
  const why = ({ ok, error }) => (ok ? "ok" : `${error.code}, ${error.message}`);
  for (const [round, [how, stop]] of Object.entries(stopsBy).entries()) {
    // A press on another app's window holds back every key until that app is in front, and the owner's
    // click before this puts Finder there: a window opened then stays behind the older ones. So TextEdit is
    // started afresh for each, with a helper that knows of no click in the one before.
    await helper?.stop();
    helper = startHelper();
    quit("TextEdit");
    const { window } = await freshEditor(helper, `held-${round}`);
    const { x, y, width, height } = window.bounds;
    point = { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
    let under;
    let front;
    const isReady = await until(async () => {
      under = (await helper.ask({ op: "windowAt", ...point })).result?.app;
      front = (await helper.ask({ op: "frontmost" })).result?.app;
      return under?.id === "com.apple.TextEdit" && front?.id === "com.apple.TextEdit";
    });
    check(isReady, `${how}: under the pointer is ${under?.id}, in front is ${front?.id}`);
    await helper.ask({ op: "watch", on: true });
    // A letter, as some of what a held Shift does would change the owner's Escape and click.
    const downs = [await key("a", "down"), await button("down")].map(why);
    await sleep(200);
    const before = ask("held");
    await stop();
    await sleep(300);
    const after = ask("held");
    const where = ask("pointer");
    const expected = how === "the owner's click" ? { x: 5, y: 400 } : point;
    check(isAt(where, expected), `${how}: the pointer is at ${where.x}, ${where.y}`);
    check(
      before.letter && before.button && !after.letter && !after.button,
      `${how}, pressed: ${downs.join(", ")}; before: letter ${before.letter}, button ${before.button}; after: letter ${after.letter}, button ${after.button}`,
    );
    const ups = [await key("a", "up"), await button("up")];
    const answer = how === "watching turned off" ? "ok" : "input_failed";
    check(
      ups.every((up) => said(up) === answer),
      `${how}, their own "up" afterwards: ${ups.map(said).join(", ")}`,
    );
  }
  await key("shift", "down");
  await button("down");
  await sleep(200);
  const during = ask("held");
  note(`held before the end: Shift ${during.shift}, button ${during.button}`);
  void typed(helper, "word ".repeat(600));
  await sleep(200);
  const took = await helper.stop();
  await sleep(300);
  const after = ask("held");
  check(during.button, "the button was down");
  check(
    !after.shift && !after.button,
    `after the helper quit while typing, in ${took} ms: Shift ${after.shift}, button ${after.button}`,
  );
}

async function secureInput() {
  console.log("Secure Input");
  const helper = startHelper();
  await freshEditor(helper, "secure");
  const other = NodeChildProcess.spawn(facts, ["secure", "4"], {
    stdio: ["ignore", "pipe", "inherit"],
  });
  const over = overOf(other, "the background program", fault);
  const isOn = new Promise((resolve) => other.stdout.once("data", () => resolve(true)));
  if (!(await Promise.race([isOn, over])))
    throw new Error("the background program ended before it kept secure input on");
  note(`a background program ${other.pid} keeps it on: ${JSON.stringify(ask("keeper"))}`);
  const allowed = await typed(helper, "x");
  check(
    said(allowed) === "secure_field",
    `kept on by a program in the background, typing into TextEdit: ${said(allowed)}`,
  );
  await over;
  check(said(await typed(helper, "x")) === "ok", "typing works once it is off");
  const script = NodePath.join(work, "ask.command");
  NodeFS.writeFileSync(script, "#!/bin/bash\nread -r -s -p 'Password:' answer\n", { mode: 0o755 });
  sh("/usr/bin/open", "-b", "com.apple.Terminal", script);
  await sleep(3_000);
  note(`Terminal keeps it on: ${JSON.stringify(ask("keeper"))}`);
  const refused = await typed(helper, "x");
  check(said(refused) === "secure_field", `Terminal asking for a password: ${said(refused)}`);
  sh("/usr/bin/killall", "Terminal");
  await helper.stop();
}

async function lazyMenus() {
  console.log("Menus Filled When They Open");
  const helper = startHelper();
  const { path, app } = await freshEditor(helper, "menus", "some text");
  const choose = async (process_, ...path_) => {
    const answer = await helper.ask({ op: "menu", ...process_, path: path_ });
    return `${path_.join(" > ")}: ${said(answer)} in ${answer.ms} ms`;
  };
  note(await choose(app, "Edit", "Spelling and Grammar", "Check Document Now"));
  note(await choose(app, "File", "Open Recent", "Clear Menu"));
  sh("/usr/bin/open", "-R", path);
  await sleep(2_000);
  const { result } = await helper.ask({ op: "windows", appIds: ["com.apple.finder"] });
  const finder = result?.windows[0];
  if (finder) {
    const there = { pid: finder.pid, appId: finder.appId };
    for (const name of ["TextEdit (default)", "TextEdit.app (default)", "TextEdit", "Other…"])
      note(await choose(there, "File", "Open With", name));
  }
  await helper.stop();
}

const plan = [
  ["windows", closedWindows],
  ["controls", nativeControls],
  ["asker", askingButton],
  ["safari", safari],
  ["typing", typingStops],
  ["stops", everythingStops],
  ["long", endsInTime],
  ["files", filesThatRun],
  ["clicked", clickThenType],
  ["lines", severalLines],
  ["lines-app", linesInAnApp],
  ["lines-chrome", linesInChrome],
  ["held", lettingGo],
  ["held-button", heldOnAButton],
  ["held-top", heldAtTheTop],
  ["held-no-name", () => heldWithoutAPlace("area", "Something Without a Name in a Full Screen")],
  [
    "held-filled",
    () => heldWithoutAPlace("filled", "a Button That Fills Its Window Below No Menu Bar", true),
  ],
  ["held-selection", heldSelection],
  ["held-file", heldFile],
  ["held-menus", menuBarStaysShut],
  ["secure", secureInput],
  ["menus", lazyMenus],
  ["corrections", corrections],
  ["electron", electron],
  ["chrome", chrome],
  ["chromium", chromium],
];
// Only when asked for: what "safari" ends with, several times over, and what measures more than it checks.
for (const [name, probe] of [
  ["safari-password", safariPassword],
  ["capture-question", captureQuestion],
  ["click-then-quit", typedAfterQuit],
  ["focus-safari", () => inSafari(focusMoves, lateMoves)],
  ["focus-chrome", () => inChrome(focusMoves, lateMoves)],
  ["works-safari", () => inSafari(movesThenWorks)],
  ["works-chrome", () => inChrome(movesThenWorks, awakeQuestions)],
  [
    "used-chrome",
    () =>
      inChrome(
        movesAndGestures,
        movesThenWorks,
        (web) => movesThenWorks(web, "in a frame"),
        (web) => movesThenWorks(web, "on key up"),
      ),
  ],
])
  if (only.includes(name)) plan.push([name, probe]);
const notChecked = [];
for (const [name, probe] of plan) {
  if (!wanted(name)) continue;
  part++;
  strays = 0;
  state = {};
  command = "";
  accessibility = null;
  try {
    await probe();
  } catch (error) {
    if (error instanceof NotDownloaded) {
      notChecked.push(name);
      note(`NOT CHECKED: ${name}, because it could not be downloaded: ${error.message}`);
    } else {
      check(false, `${name} could not be tried: ${error.message.slice(0, 700)}`);
      picture(name);
    }
  }
  if (strays > 0)
    note(`${name}: a page left open by an earlier part asked or reported ${strays} times`);
}
const missed = notChecked.length > 0 ? `; NOT CHECKED (no download): ${notChecked.join(", ")}` : "";
const result = `Hands probe: ${passed} checks passed, ${failed} FAILED, ${limits} known limits measured${missed}`;
console.log(result);
if (process.env.SUMMARY) NodeFS.appendFileSync(process.env.SUMMARY, `\n${result}\n`);
process.exit(failed === 0 ? 0 : 1);
