// Static markup only. The sandboxed preload owns the controls and never loads a remote page.
export const directorOverlayHtml = `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:; form-action 'none'; base-uri 'none'">
<title>Director Call</title>
<style>
*{box-sizing:border-box}
body{margin:0;background:transparent;overflow:hidden;color:#fff;font:500 14px/1.3 -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;user-select:none}
main{display:flex;flex-direction:column;align-items:center;padding:4px 8px}
[hidden]{display:none!important}
button{appearance:none;display:grid;place-items:center;flex:none;color:inherit;background:none;font:inherit;cursor:pointer;border:0;padding:0;width:44px;height:44px;border-radius:50%;transition:background .15s ease-out}
button:hover{background:#ffffff20}
button:focus-visible{outline:2px solid #9ad9ff;outline-offset:-3px}
button:active{background:#ffffff36}
svg{width:19px;height:19px;fill:none;stroke:currentColor;stroke-linecap:round;stroke-linejoin:round;stroke-width:1.8}
#orb{width:66px;height:66px;position:relative;z-index:1;margin-bottom:-7px;background:none}
#orb img{position:absolute;inset:0;width:100%;height:100%;object-fit:contain;pointer-events:none;transition:opacity .42s ease}
#orb [data-layer="fast"]{opacity:0}
body:is([data-phase="working"],[data-phase="transcribing"]) #orb [data-layer="fast"]{opacity:1}
body[data-phase="problem"] #orb img{opacity:.5}
body[data-phase="problem"] #orb [data-layer="fast"]{opacity:0}
body[data-phase="problem"] #status{color:#ffb4ab}
form,aside{display:flex;align-items:center;background:rgba(24,28,38,.96);border:1px solid #ffffff24;border-radius:26px;box-shadow:0 4px 12px #0004}
form{position:relative;isolation:isolate;overflow:hidden;padding:1px;gap:1px;max-width:100%}
form::before,form::after{content:"";position:absolute;inset:0;z-index:-1;opacity:0;transition:opacity .7s ease}
form::before{background:radial-gradient(70% 110% at 50% -10%,#4d9dffb8,#4d9dff00)}
form::after{background:radial-gradient(70% 110% at 50% 110%,#4d9dffb8,#4d9dff00)}
body[data-phase="speaking"] form::before{opacity:1;animation:breathe 3.75s ease-in-out infinite}
body[data-muted="false"]:is([data-phase="listening"],[data-phase="hearing"]) form::after{opacity:1;animation:breathe 5s ease-in-out infinite}
@keyframes breathe{0%,100%{opacity:.4}50%{opacity:1}}
#status{width:auto;min-width:76px;white-space:nowrap;padding:0 3px 0 12px;border-radius:22px;font-weight:600}
#stop span,#send span{display:grid;place-items:center;width:34px;height:34px;border-radius:50%;background:#dc2f3c;color:#fff;transition:background .15s ease-out}
#stop svg{fill:currentColor;stroke:none;transform:rotate(135deg)}
#stop:hover span{background:#c02532}
#send span{background:#93d3ff;color:#10253e}
#mic[data-muted="false"] .off,#mic[data-muted="true"] .on{display:none}
#mic[data-muted="true"]{color:#ffd399}
body[data-editing="true"] form{width:100%;border-color:#73beff;box-shadow:0 0 0 2px #479eff44,0 4px 12px #0003}
input{flex:1;min-width:0;background:none;color:white;font:inherit;font-size:15px;border:0;outline:0;padding:6px 0 6px 15px;caret-color:#9fe2ff;user-select:text}
input::placeholder{color:#d6dce8}
aside{border-radius:16px;text-wrap:balance;text-align:center;padding:6px 12px;margin-top:6px;font-size:13px}
@media(prefers-reduced-motion:reduce){button,#stop span,#send span,#orb img,form::before,form::after{transition:none;animation:none!important}}
</style></head>
<body><main>
<button id="orb" aria-label="Type to Director" title="Type to Director"></button>
<form aria-label="Director Call">
<button type="button" id="status" aria-live="polite" title="Type to Director"></button>
<input id="draft" type="text" maxlength="4000" placeholder="Talk or Type" aria-label="Message the Director" autocomplete="off" spellcheck="false" hidden>
<button type="button" id="mic" aria-label="Mute">
<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 19v3m-4 0h8M5 10v2a7 7 0 0 0 12 5"/>
<path class="on" d="M19 10v2a7 7 0 0 1-2 5M9 5a3 3 0 0 1 6 0v7a3 3 0 0 1-6 0Z"/>
<path class="off" d="M3 3l18 18M9 10v2a3 3 0 0 0 4 3m2-6V5a3 3 0 0 0-6 0m10 5v2"/></svg>
</button>
<button id="send" type="submit" aria-label="Send Message" title="Send Message" hidden><span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 20V4m-7 7 7-7 7 7"/></svg></span></button>
<button type="button" id="stop" aria-label="End Director Call" title="Hang Up"><span><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M13.832 16.568a1 1 0 0 0 1.213-.303l.355-.465A2 2 0 0 1 17 15h3a2 2 0 0 1 2 2v3a2 2 0 0 1-2 2A18 18 0 0 1 2 4a2 2 0 0 1 2-2h3a2 2 0 0 1 2 2v3a2 2 0 0 1-.8 1.6l-.468.351a1 1 0 0 0-.292 1.233 14 14 0 0 0 6.392 6.384"/></svg></span></button>
</form>
<aside role="status" hidden>Waiting for Your Confirmation</aside>
</main></body></html>`;
