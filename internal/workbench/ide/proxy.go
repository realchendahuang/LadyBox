package ide

import (
	"bytes"
	"compress/gzip"
	"compress/zlib"
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httputil"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/sylvinus/agent-vm/internal/workbench/core"
)

const (
	pureCSSPath                 = "/__ladybox/pure.css"
	chromeJSPath                = "/__ladybox/chrome.js"
	modeAPIPath                 = "/__ladybox/mode"
	pureCSSLinkTag              = `<link rel="stylesheet" href="/__ladybox/pure.css">`
	chromeScriptTag             = `<script src="/__ladybox/chrome.js"></script>`
	codeServerSessionCookieName = "code-server-session"
	maxHTMLInject               = 4 << 20
	maxChromeJSRewrite          = 1 << 20
)

var chromeJSParentOriginPattern = regexp.MustCompile(`(?m)^([ \t]*var[ \t]+parentOrigin[ \t]*=[ \t]*)(?:"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')([ \t]*;)`)

const pureChromeCSS = `/* LadyBox Chrome-less Pure Claude Mode */
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.activitybar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.sidebar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.auxiliarybar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.statusbar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.titlebar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .part.panel,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .menubar,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .breadcrumbs-control {
  display: none !important;
  height: 0 !important;
  width: 0 !important;
  min-height: 0 !important;
  min-width: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
/* Collapse VS Code's top-level vertical split-view slots reserved for .part.titlebar,
   .part.statusbar, and (when closed) .part.panel, and pull .part.editor up to
   top: 0 / height: 100% when the built-in terminal panel is closed (.nopanel).
   When the user opens VS Code's built-in terminal in pure mode, .nopanel is removed
   and VS Code's native vertical split-view lays out editor + terminal cleanly. */
html:not([data-ladybox-mode="ide"]) .monaco-workbench .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.titlebar),
html:not([data-ladybox-mode="ide"]) .monaco-workbench .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.statusbar),
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(> .part.panel) {
  display: none !important;
  height: 0 !important;
  min-height: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(.part.editor),
html:not([data-ladybox-mode="ide"]) .monaco-workbench.nopanel .part.editor .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:only-child {
  top: 0 !important;
  height: 100% !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .monaco-split-view2.vertical > .monaco-scrollable-element > .split-view-container > .split-view-view:has(.part.editor)::before {
  display: none !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor > .content {
  height: 100% !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .editor-group-container:not(.empty) {
  display: flex !important;
  flex-direction: column !important;
  height: 100% !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .editor-group-container:not(.empty) > .title {
  flex: 0 0 auto !important;
}
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .editor-group-container:not(.empty) > .editor-container {
  flex: 1 1 0% !important;
  height: auto !important;
  min-height: 0 !important;
}
/* Hide the editor group title bar whenever only a single editor group exists in pure mode,
   and always hide the primary (first/left) Claude group title bar during horizontal splits
   so single-group chat and split left-hand Claude never show duplicate title/close bars while
   right-hand file/Diff panes display full multi-tab strips and close buttons. */
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor:not(:has(.split-view-view:not(:only-child))) .split-view-view:only-child .editor-group-container > .title,
html:not([data-ladybox-mode="ide"]) .monaco-workbench .part.editor .monaco-split-view2.horizontal > .monaco-scrollable-element > .split-view-container > .split-view-view:first-child:not(:has(.monaco-split-view2)) .editor-group-container > .title {
  display: none !important;
  height: 0 !important;
  min-height: 0 !important;
  overflow: hidden !important;
  pointer-events: none !important;
}
`

const ideChromeCSS = "/* LadyBox IDE Mode: full VS Code chrome enabled */\n"

func buildChromeJS(initialMode, wbOrigin string, initialTypography ...ideTypography) string {
	mode := ModePure
	if initialMode == ModeIDE {
		mode = ModeIDE
	}
	typo := ideTypography{CodeFontSize: 12, ClaudeFontSize: 14}
	if len(initialTypography) > 0 {
		if initialTypography[0].CodeFontSize >= 10 && initialTypography[0].CodeFontSize <= 24 {
			typo.CodeFontSize = initialTypography[0].CodeFontSize
		}
		if initialTypography[0].ClaudeFontSize >= 11 && initialTypography[0].ClaudeFontSize <= 22 {
			typo.ClaudeFontSize = initialTypography[0].ClaudeFontSize
		}
		typo.CodeFontFamily = sanitizeIDEFontFamily(initialTypography[0].CodeFontFamily)
		typo.ClaudeFontFamily = sanitizeIDEFontFamily(initialTypography[0].ClaudeFontFamily)
	}
	typoJSONBytes, err := json.Marshal(typo)
	if err != nil {
		typoJSONBytes = []byte(`{"codeFontSize":12,"codeFontFamily":"","claudeFontSize":14,"claudeFontFamily":""}`)
	}
	return `(function(){
var mode=` + strconv.Quote(mode) + `;
var parentOrigin=` + strconv.Quote(wbOrigin) + `;
var typography=` + string(typoJSONBytes) + `;
var pureLoaded=mode==="pure";
var readySent=false;
document.documentElement.dataset.ladyboxMode=mode;
function cleanFontSize(v,lo,hi,fallback){
  var n=Number(v);
  if(!isFinite(n))return fallback;
  n=Math.round(n);
  return n>=lo&&n<=hi?n:fallback;
}
function cleanFontFamily(v){
  if(typeof v!=="string")return "";
  var s=v.trim();
  if(!s||s.length>200||/[;{}<>\\()\r\n]/.test(s))return "";
  var dq=0,sq=0;
  for(var i=0;i<s.length;i++){
    var c=s.charCodeAt(i);
    if(c<0x20||c===0x7f||(c>=0x80&&c<=0x9f))return "";
    if(c===34)dq++;else if(c===39)sq++;
  }
  if(dq%2!==0||sq%2!==0)return "";
  return s;
}
function normalizeTypography(raw){
  if(!raw||typeof raw!=="object")return typography;
  return {
    codeFontSize:cleanFontSize(raw.codeFontSize,10,24,typography.codeFontSize||12),
    codeFontFamily:raw.codeFontFamily!==undefined?cleanFontFamily(raw.codeFontFamily):(typography.codeFontFamily||""),
    claudeFontSize:cleanFontSize(raw.claudeFontSize,11,22,typography.claudeFontSize||14),
    claudeFontFamily:raw.claudeFontFamily!==undefined?cleanFontFamily(raw.claudeFontFamily):(typography.claudeFontFamily||"")
  };
}
function buildTypographyCSS(t,isWebview){
  var claudeSize=cleanFontSize(t&&t.claudeFontSize,11,22,14);
  var codeSize=cleanFontSize(t&&t.codeFontSize,10,24,12);
  var claudeFamily=cleanFontFamily(t&&t.claudeFontFamily);
  var codeFamily=cleanFontFamily(t&&t.codeFontFamily);
  var claudeStack=claudeFamily?(claudeFamily+', -apple-system, BlinkMacSystemFont, "PingFang SC", "Helvetica Neue", sans-serif'):"";
  var codeStack=codeFamily?(codeFamily+', "JetBrains Mono", Menlo, Monaco, "Courier New", monospace'):"";
  var lines=[];
  if(!isWebview){
    var rootDecls=[
      "--ladybox-claude-font-size:"+claudeSize+"px",
      "--ladybox-code-font-size:"+codeSize+"px",
      "--vscode-chat-font-size:"+claudeSize+"px"
    ];
    if(claudeStack)rootDecls.push("--vscode-font-family:"+claudeStack);
    if(codeStack)rootDecls.push("--vscode-editor-font-family:"+codeStack);
    lines.push(":root{"+rootDecls.join(";")+";}");
    if(claudeStack){
      lines.push(".monaco-workbench,.monaco-workbench .part.sidebar,.monaco-workbench .part.titlebar,.monaco-workbench .part.statusbar,.monaco-workbench .tabs-container,.monaco-workbench .quick-input-widget{font-family:"+claudeStack+" !important;}");
    }
    return lines.join("\n");
  }
  var rootVars=[
    "--vscode-font-size:"+claudeSize+"px !important",
    "--vscode-chat-font-size:"+claudeSize+"px !important",
    "--vscode-editor-font-size:"+codeSize+"px !important",
    "--ladybox-claude-font-size:"+claudeSize+"px",
    "--ladybox-code-font-size:"+codeSize+"px"
  ];
  if(claudeStack){
    rootVars.push("--vscode-font-family:"+claudeStack+" !important");
    rootVars.push("--font-sans:"+claudeStack+" !important");
  }
  if(codeStack){
    rootVars.push("--vscode-editor-font-family:"+codeStack+" !important");
    rootVars.push("--font-mono:"+codeStack+" !important");
  }
  lines.push(":root{"+rootVars.join(";")+";}");
  var scaledRem=(16*claudeSize/14).toFixed(3);
  lines.push("html{font-size:"+scaledRem+"px !important;}");
  lines.push("body{font-size:"+claudeSize+"px !important;"+(claudeStack?"font-family:"+claudeStack+" !important;":"")+"}");
  if(claudeStack){
    lines.push('body button,body input,body textarea,body select,body [contenteditable="true"],body [contenteditable=""]{font-family:'+claudeStack+" !important;}");
  }
  lines.push('body textarea,body input[type="text"],body input[type="search"],body [contenteditable="true"],body [contenteditable=""]{font-size:'+claudeSize+"px !important;}");
  lines.push("code,pre,kbd,samp,pre code{font-size:"+codeSize+"px !important;"+(codeStack?"font-family:"+codeStack+" !important;":"")+"}");
  lines.push('.codicon,[class*="codicon-"]{font-family:codicon !important;}');
  return lines.join("\n");
}
var observedDocs=typeof WeakSet==="function"?new WeakSet():null;
var boundFrames=typeof WeakSet==="function"?new WeakSet():null;
function injectTypographyIntoDoc(doc,depth){
  if(!doc||depth>4)return;
  try{
    var host=doc.head||doc.documentElement;
    if(host&&typeof doc.getElementById==="function"){
      var css=buildTypographyCSS(typography,depth>0);
      var styleEl=doc.getElementById("ladybox-typography");
      if(!styleEl&&typeof doc.createElement==="function"){
        styleEl=doc.createElement("style");
        styleEl.id="ladybox-typography";
        host.appendChild(styleEl);
      }
      if(styleEl&&styleEl.textContent!==css){
        styleEl.textContent=css;
      }
    }
  }catch(_){}
  if(observedDocs&&!observedDocs.has(doc)&&typeof MutationObserver==="function"&&doc.documentElement){
    observedDocs.add(doc);
    try{
      new MutationObserver(function(records){
        var hasNewFrame=false;
        for(var r=0;r<records.length;r++){
          var added=records[r].addedNodes;
          if(!added)continue;
          for(var a=0;a<added.length;a++){
            var node=added[a];
            if(!node||node.nodeType!==1)continue;
            var tag=(node.tagName||"").toUpperCase();
            if(tag==="IFRAME"||(typeof node.querySelector==="function"&&node.querySelector("iframe"))){
              hasNewFrame=true;
              break;
            }
          }
          if(hasNewFrame)break;
        }
        if(hasNewFrame)injectTypographyIntoDoc(doc,depth);
      }).observe(doc.documentElement,{childList:true,subtree:true});
    }catch(_){}
  }
  if(typeof doc.querySelectorAll==="function"){
    try{
      var frames=doc.querySelectorAll("iframe");
      for(var f=0;f<frames.length;f++){
        var fr=frames[f];
        if(boundFrames&&!boundFrames.has(fr)&&typeof fr.addEventListener==="function"){
          boundFrames.add(fr);
          (function(targetFrame,nextDepth){
            targetFrame.addEventListener("load",function(){
              try{
                if(targetFrame.contentDocument){
                  injectTypographyIntoDoc(targetFrame.contentDocument,nextDepth);
                }
              }catch(_){}
            });
          })(fr,depth+1);
        }
        try{
          if(fr.contentDocument){
            injectTypographyIntoDoc(fr.contentDocument,depth+1);
          }
        }catch(_){}
      }
    }catch(_){}
  }
}
function applyTypography(next){
  typography=normalizeTypography(next);
  injectTypographyIntoDoc(document,0);
}
applyTypography(typography);
function postToParent(msg){
  if(!parentOrigin||!window.parent||window.parent===window)return;
  try{window.parent.postMessage(msg,parentOrigin);}catch(_){}
}
function fireResize(){
  try{window.dispatchEvent(new Event("resize"));}catch(_){}
}
function notifyReady(){
  if(readySent)return;
  readySent=true;
  postToParent({type:"ladybox:ready",mode:mode,frameName:window.name||""});
}
function ensurePureCSS(){
  if(pureLoaded)return;
  var links=document.querySelectorAll('link[rel="stylesheet"]');
  for(var i=0;i<links.length;i++){
    var href=links[i].getAttribute("href")||"";
    if(href.indexOf("/__ladybox/pure.css")===0){
      links[i].setAttribute("href","/__ladybox/pure.css?mode=pure");
      pureLoaded=true;
      return;
    }
  }
  var el=document.createElement("link");
  el.rel="stylesheet";
  el.href="/__ladybox/pure.css?mode=pure";
  (document.head||document.documentElement).appendChild(el);
  pureLoaded=true;
}
function applyMode(next){
  if(next!=="pure"&&next!=="ide")return;
  if(next==="pure")ensurePureCSS();
  var changed=document.documentElement.dataset.ladyboxMode!==next;
  mode=next;
  document.documentElement.dataset.ladyboxMode=next;
  if(changed){
    fireResize();
    setTimeout(fireResize,150);
    setTimeout(fireResize,500);
  }
}
function isMonacoHelper(el){
  if(!el||!el.classList)return false;
  return el.classList.contains("inputarea")||el.classList.contains("ime-text-area")||el.classList.contains("xterm-helper-textarea");
}
function isVisibleEditable(el){
  if(!el||el.disabled||el.readOnly)return false;
  if(isMonacoHelper(el))return false;
  if(typeof el.getBoundingClientRect==="function"){
    var r=el.getBoundingClientRect();
    if(r&&(r.width===0||r.height===0))return false;
  }
  return true;
}
function isEditableEl(el){
  if(!el||!isVisibleEditable(el))return false;
  var tag=(el.tagName||"").toUpperCase();
  if(tag==="TEXTAREA")return true;
  if(tag==="INPUT"){
    var t=(el.type||"text").toLowerCase();
    return t==="text"||t==="search"||t==="";
  }
  if(el.isContentEditable)return true;
  if(typeof el.getAttribute==="function"){
    var ce=el.getAttribute("contenteditable");
    if(ce==="true"||ce==="")return true;
  }
  return false;
}
function findPromptTargetInDoc(doc,depth){
  if(!doc||depth>3)return null;
  if(isEditableEl(doc.activeElement))return {doc:doc,el:doc.activeElement};
  var selectors=[
    '[data-testid*="prompt" i][contenteditable="true"]',
    '[data-testid*="prompt" i] textarea',
    '[aria-label*="claude" i][contenteditable="true"]',
    '[aria-label*="message" i][contenteditable="true"]',
    '[contenteditable="true"]',
    '[contenteditable=""]',
    'textarea:not(.inputarea):not(.ime-text-area):not(.xterm-helper-textarea)'
  ];
  if(typeof doc.querySelectorAll==="function"){
    for(var s=0;s<selectors.length;s++){
      try{
        var nodes=doc.querySelectorAll(selectors[s]);
        for(var i=0;i<nodes.length;i++){
          if(isEditableEl(nodes[i]))return {doc:doc,el:nodes[i]};
        }
      }catch(_){}
    }
    try{
      var frames=doc.querySelectorAll("iframe");
      for(var f=0;f<frames.length;f++){
        try{
          var subDoc=frames[f].contentDocument;
          if(subDoc){
            var found=findPromptTargetInDoc(subDoc,depth+1);
            if(found)return found;
          }
        }catch(_){}
      }
    }catch(_){}
  }
  return null;
}
function dispatchTextInputEvent(doc,el,text){
  var view=doc&&doc.defaultView?doc.defaultView:window;
  var ev=null;
  try{
    if(view&&typeof view.InputEvent==="function"){
      ev=new view.InputEvent("input",{bubbles:true,cancelable:false,inputType:"insertText",data:text});
    }
  }catch(_){}
  if(!ev){
    try{
      var EvCtor=view&&typeof view.Event==="function"?view.Event:Event;
      ev=new EvCtor("input",{bubbles:true});
    }catch(_){}
  }
  if(ev&&typeof el.dispatchEvent==="function"){
    try{el.dispatchEvent(ev);}catch(_){}
  }
}
function insertIntoTarget(target,text){
  var doc=target.doc;
  var el=target.el;
  try{if(typeof el.focus==="function")el.focus();}catch(_){}
  var tag=(el.tagName||"").toUpperCase();
  if(tag==="TEXTAREA"||tag==="INPUT"){
    var before=typeof el.value==="string"?el.value:"";
    var inserted=false;
    try{
      if(typeof doc.execCommand==="function"&&doc.execCommand("insertText",false,text)){
        inserted=true;
      }
    }catch(_){}
    if(!inserted||(typeof el.value==="string"&&el.value===before)){
      var start=typeof el.selectionStart==="number"?el.selectionStart:before.length;
      var end=typeof el.selectionEnd==="number"?el.selectionEnd:before.length;
      var nextVal=before.slice(0,start)+text+before.slice(end);
      try{
        var proto=Object.getPrototypeOf(el);
        var desc=proto&&Object.getOwnPropertyDescriptor(proto,"value");
        if(desc&&typeof desc.set==="function"){
          desc.set.call(el,nextVal);
        }else{
          el.value=nextVal;
        }
      }catch(_){
        el.value=nextVal;
      }
      var caret=start+text.length;
      try{if(typeof el.setSelectionRange==="function")el.setSelectionRange(caret,caret);}catch(_){}
      dispatchTextInputEvent(doc,el,text);
    }
    return true;
  }
  var view=doc&&doc.defaultView?doc.defaultView:window;
  try{
    if(view&&typeof view.getSelection==="function"&&typeof doc.createRange==="function"){
      var sel=view.getSelection();
      if(sel&&(sel.rangeCount===0||(typeof el.contains==="function"&&!el.contains(sel.anchorNode)))){
        var range=doc.createRange();
        range.selectNodeContents(el);
        range.collapse(false);
        sel.removeAllRanges();
        sel.addRange(range);
      }
    }
  }catch(_){}
  var ceInserted=false;
  try{
    if(typeof doc.execCommand==="function"&&doc.execCommand("insertText",false,text)){
      ceInserted=true;
    }
  }catch(_){}
  if(!ceInserted){
    try{
      if(typeof doc.createTextNode==="function"&&typeof el.appendChild==="function"){
        el.appendChild(doc.createTextNode(text));
      }else{
        el.textContent=(el.textContent||"")+text;
      }
      dispatchTextInputEvent(doc,el,text);
    }catch(_){
      return false;
    }
  }
  return true;
}
function handleInsertPrompt(d){
  var reqId=d&&d.requestId!==undefined?d.requestId:"";
  var text=d&&typeof d.text==="string"?d.text:"";
  if(!text||text.length>65536){
    postToParent({type:"ladybox:insertPromptResult",ok:false,requestId:reqId});
    return;
  }
  var target=findPromptTargetInDoc(document,0);
  var ok=target?insertIntoTarget(target,text):false;
  postToParent({type:"ladybox:insertPromptResult",ok:!!ok,requestId:reqId});
}
window.addEventListener("message",function(ev){
  if(parentOrigin&&ev.origin!==parentOrigin)return;
  var d=ev.data;
  if(!d||typeof d!=="object")return;
  if(d.type==="ladybox:layoutMode"&&(d.mode==="pure"||d.mode==="ide")){
    applyMode(d.mode);
  }else if(d.type==="ladybox:typography"&&d.typography&&typeof d.typography==="object"){
    applyTypography(d.typography);
  }else if(d.type==="ladybox:insertPrompt"){
    handleInsertPrompt(d);
  }
});
window.addEventListener("keydown",function(ev){
  if(!ev||ev.isComposing)return;
  var primary=ev.metaKey&&!ev.ctrlKey&&!ev.altKey;
  if(!primary)return;
  var k=(ev.key||"").toLowerCase();
  var action="";
  if(k==="n"&&!ev.shiftKey){
    action="newConversation";
  }else if(k==="b"&&!ev.shiftKey){
    action="toggleSidebar";
  }else if(k==="j"&&!ev.shiftKey){
    action="toggleTerminal";
  }else if(k==="e"&&ev.shiftKey){
    action="toggleIdeMode";
  }else if(k===","&&!ev.shiftKey){
    action="settings";
  }else if(k==="o"&&!ev.shiftKey){
    action="openProject";
  }else if(k==="enter"&&ev.shiftKey){
    action="newTerminal";
  }else if(mode==="pure"&&!ev.shiftKey&&!ev.altKey&&(k==="w"||k==="t")){
    action=k==="w"?"closeTab":"newTab";
  }
  if(!action)return;
  ev.preventDefault();
  if(typeof ev.stopImmediatePropagation==="function")ev.stopImmediatePropagation();
  ev.stopPropagation();
  if(!ev.repeat){
    postToParent({type:"ladybox:shortcut",action:action});
  }
},true);
var fetching=false;
function syncFromServer(){
  if(fetching)return;
  fetching=true;
  fetch("/__ladybox/mode",{credentials:"same-origin",cache:"no-store"})
    .then(function(r){return r.ok?r.json():null;})
    .then(function(d){
      if(d&&(d.mode==="pure"||d.mode==="ide"))applyMode(d.mode);
      if(d&&d.typography&&typeof d.typography==="object")applyTypography(d.typography);
    })
    .catch(function(){})
    .finally(function(){fetching=false;});
}
function attachObserver(){
  var wb=document.querySelector(".monaco-workbench");
  if(!wb){setTimeout(attachObserver,120);return;}
  injectTypographyIntoDoc(document,0);
  setTimeout(function(){injectTypographyIntoDoc(document,0);},400);
  setTimeout(function(){injectTypographyIntoDoc(document,0);},1200);
  setTimeout(function(){injectTypographyIntoDoc(document,0);},2600);
  if(mode==="pure"){
    fireResize();
    setTimeout(function(){
      if(mode==="pure")fireResize();
      notifyReady();
    },150);
    setTimeout(function(){
      if(mode==="pure")fireResize();
    },500);
    setTimeout(function(){
      if(mode==="pure")fireResize();
    },1200);
  }else{
    setTimeout(notifyReady,120);
  }
  var lastNoStatus=wb.classList.contains("nostatusbar");
  new MutationObserver(function(){
    var cur=wb.classList.contains("nostatusbar");
    if(cur!==lastNoStatus){
      lastNoStatus=cur;
      syncFromServer();
    }
  }).observe(wb,{attributes:true,attributeFilter:["class"]});
}
if(document.readyState==="loading"){
  document.addEventListener("DOMContentLoaded",attachObserver,{once:true});
}else{
  attachObserver();
}
})();
`
}

// ProxyHandler returns the standalone HTTP/WebSocket handler bound strictly to localhost:<ide_port>.
func (s *Service) ProxyHandler() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ideOrigin, _, wbOrigin := s.originAndPort()
		expectedHost := s.expectedIDEHost()
		if expectedHost == "" || r.Host != expectedHost {
			writeIDEError(w, http.StatusForbidden, "host_refused", "Host refused")
			return
		}

		// 1. Single-use ticket bootstrap (?ticket=...).
		if r.Method == http.MethodGet {
			if rawTicket := r.URL.Query().Get("ticket"); rawTicket != "" {
				s.handleTicketRedemption(w, r, rawTicket, ideOrigin, wbOrigin)
				return
			}
		}

		// 2. Authenticate all subsequent requests via HttpOnly localhost:<ide_port> cookie.
		cookieName := s.cookieName()
		ck, err := r.Cookie(cookieName)
		if err != nil {
			writeIDEError(w, http.StatusUnauthorized, "ide_session_required", "IDE 会话无效或已过期")
			return
		}
		sess, ok := s.lookupSession(ck.Value)
		if !ok {
			writeIDEError(w, http.StatusUnauthorized, "ide_session_required", "IDE 会话无效或已过期")
			return
		}

		// 3. Reject cross-origin WebSocket upgrades and non-GET/HEAD requests.
		isWS := strings.EqualFold(r.Header.Get("Upgrade"), "websocket")
		if isWS || (r.Method != http.MethodGet && r.Method != http.MethodHead) {
			if r.Header.Get("Origin") != ideOrigin {
				writeIDEError(w, http.StatusForbidden, "origin_refused", "Origin refused")
				return
			}
		}

		relayMode := sess.UpstreamOrigin != "" && sess.UpstreamCookie != nil

		// 4. Serve dynamic pure/IDE toggle assets directly on non-relay listeners (or relay to workload).
		if !relayMode && r.Method == http.MethodGet && (r.URL.Path == pureCSSPath || r.URL.Path == chromeJSPath || r.URL.Path == modeAPIPath) {
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Referrer-Policy", "no-referrer")
			w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
			w.Header().Set("Content-Security-Policy", rewriteFrameAncestorsCSP("", wbOrigin, ideOrigin))
			switch r.URL.Path {
			case pureCSSPath:
				w.Header().Set("Content-Type", "text/css; charset=utf-8")
				reqMode := r.URL.Query().Get("mode")
				if reqMode == ModePure || (reqMode != ModeIDE && s.mode() != ModeIDE) {
					_, _ = io.WriteString(w, pureChromeCSS)
				} else {
					_, _ = io.WriteString(w, ideChromeCSS)
				}
			case chromeJSPath:
				w.Header().Set("Content-Type", "application/javascript; charset=utf-8")
				_, _ = io.WriteString(w, buildChromeJS(s.mode(), wbOrigin, s.resolveSavedAppearanceTypography("")))
			case modeAPIPath:
				w.Header().Set("Content-Type", "application/json; charset=utf-8")
				payload, _ := json.Marshal(struct {
					Mode       string        `json:"mode"`
					Typography ideTypography `json:"typography"`
				}{
					Mode:       s.mode(),
					Typography: s.resolveSavedAppearanceTypography(""),
				})
				_, _ = w.Write(payload)
			}
			return
		}

		var (
			target          *url.URL
			transport       http.RoundTripper
			guestAuthCookie string
		)
		if relayMode {
			u, parseErr := url.Parse(sess.UpstreamOrigin)
			if parseErr != nil || u.Scheme != "http" || u.Hostname() != "localhost" || u.Port() == "" {
				writeIDEError(w, http.StatusBadGateway, "ide_upstream_invalid", "IDE 转发地址无效")
				return
			}
			target = u
			transport = s.relayTransport
		} else {
			u, parseErr := url.Parse(s.guestBaseURL())
			if parseErr != nil {
				writeIDEError(w, http.StatusBadGateway, "ide_upstream_invalid", "隔离环境 IDE 地址无效")
				return
			}
			target = u
			guestAuthCookie = s.ensureGuestAuthCookie(r.Context())
			transport = &codeServerAuthRoundTripper{svc: s, base: s.guestTransport}
		}

		proxy := &httputil.ReverseProxy{
			Transport:     transport,
			FlushInterval: -1,
			BufferPool:    core.ProxyBufferPool(),
			Rewrite: func(p *httputil.ProxyRequest) {
				p.SetURL(target)
				// RFC 6265 shares cookies across ports on localhost. Never forward
				// workbench or browser-side cookies to guest code-server or upstream.
				p.Out.Header.Del("Cookie")
				if relayMode {
					p.Out.Host = target.Host
					p.Out.Header.Set("Origin", sess.UpstreamOrigin)
					p.Out.AddCookie(sess.UpstreamCookie)
				} else {
					// Preserve localhost:<ide_port> Host so code-server origin checks match.
					p.Out.Host = p.In.Host
					if guestAuthCookie != "" {
						p.Out.AddCookie(&http.Cookie{
							Name:  codeServerSessionCookieName,
							Value: guestAuthCookie,
						})
					}
				}
				if p.In.Method == http.MethodGet && (p.In.URL.Path == "/" || (relayMode && p.In.URL.Path == chromeJSPath)) {
					p.Out.Header.Set("Accept-Encoding", "identity")
				}
			},
			ModifyResponse: func(resp *http.Response) error {
				resp.Header.Del("Set-Cookie")
				resp.Header.Del("X-Frame-Options")
				resp.Header.Set("X-Content-Type-Options", "nosniff")
				resp.Header.Set("Referrer-Policy", "no-referrer")
				resp.Header.Set("Cross-Origin-Resource-Policy", "same-origin")
				resp.Header.Set("Content-Security-Policy", rewriteFrameAncestorsCSP(resp.Header.Get("Content-Security-Policy"), wbOrigin, ideOrigin))

				if relayMode {
					if loc := resp.Header.Get("Location"); loc != "" {
						if rewritten, ok := rewriteRedirectLocation(loc, sess.UpstreamOrigin, ideOrigin); ok {
							resp.Header.Set("Location", rewritten)
						}
					}
					if resp.StatusCode == http.StatusOK &&
						resp.Request != nil &&
						resp.Request.Method == http.MethodGet &&
						resp.Request.URL.Path == chromeJSPath {
						if err := rewriteChromeJSParentOriginResponse(resp, wbOrigin); err != nil {
							return err
						}
					}
					return nil
				}

				if resp.StatusCode == http.StatusOK &&
					resp.Request != nil &&
					resp.Request.Method == http.MethodGet &&
					resp.Request.URL.Path == "/" &&
					isHTMLContentType(resp.Header.Get("Content-Type")) {
					if err := injectPureCSSIntoResponse(resp); err != nil {
						return err
					}
				}
				return nil
			},
			ErrorHandler: func(rw http.ResponseWriter, _ *http.Request, err error) {
				s.logger.Warn("ide reverse proxy error", slog.Any("err", err))
				writeIDEError(rw, http.StatusBadGateway, "ide_unreachable", "隔离环境 IDE 服务连接中断")
			},
		}
		proxy.ServeHTTP(w, r)
	})
}

func (s *Service) handleTicketRedemption(w http.ResponseWriter, r *http.Request, rawTicket, ideOrigin, wbOrigin string) {
	ticket, ok := s.consumeTicket(rawTicket)
	if !ok {
		writeIDEError(w, http.StatusUnauthorized, "ide_ticket_invalid", "IDE 访问凭证无效或已过期")
		return
	}

	var upstreamCookie *http.Cookie
	if ticket.UpstreamTicketURL != "" {
		ck, err := s.exchangeGatewayUpstreamTicket(r.Context(), ticket.UpstreamOrigin, ticket.UpstreamTicketURL)
		if err != nil {
			s.logger.Warn("gateway upstream ide ticket exchange failed", slog.Any("err", err))
			writeIDEError(w, http.StatusBadGateway, "ide_gateway_exchange_failed", "无法建立隔离环境 IDE 会话")
			return
		}
		upstreamCookie = ck
	}

	if ticket.Mode == ModePure || ticket.Mode == ModeIDE {
		_ = s.setMode(ticket.Mode, ticket.Project)
	} else if ticket.Project != "" {
		s.setActiveProject(ticket.Project)
	}

	sessionToken := s.createSession(ticket.UpstreamOrigin, upstreamCookie)
	http.SetCookie(w, &http.Cookie{
		Name:     s.cookieName(),
		Value:    sessionToken,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
	})

	q := r.URL.Query()
	q.Del("ticket")
	if ticket.GuestFolder != "" {
		q.Set("folder", ticket.GuestFolder)
	}
	cleanPath := r.URL.Path
	if cleanPath == "" || !strings.HasPrefix(cleanPath, "/") || strings.HasPrefix(cleanPath, "//") || strings.Contains(cleanPath, "\\") {
		cleanPath = "/"
	}
	targetURL := (&url.URL{Path: cleanPath, RawQuery: q.Encode()}).RequestURI()
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Referrer-Policy", "no-referrer")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.Header().Set("Content-Security-Policy", rewriteFrameAncestorsCSP("", wbOrigin, ideOrigin))
	http.Redirect(w, r, targetURL, http.StatusFound) //nolint:gosec // Same-origin relative path validated above (single leading "/", no host/scheme).
}

func rewriteRedirectLocation(loc, upstreamOrigin, ideOrigin string) (string, bool) {
	if loc == "" || upstreamOrigin == "" || ideOrigin == "" {
		return "", false
	}
	locURL, err := url.Parse(loc)
	if err != nil || !locURL.IsAbs() || locURL.User != nil {
		return "", false
	}
	upURL, err := url.Parse(upstreamOrigin)
	if err != nil || !upURL.IsAbs() || upURL.User != nil {
		return "", false
	}
	ideURL, err := url.Parse(ideOrigin)
	if err != nil || !ideURL.IsAbs() || ideURL.User != nil {
		return "", false
	}
	if !strings.EqualFold(locURL.Scheme, upURL.Scheme) || !strings.EqualFold(locURL.Host, upURL.Host) {
		return "", false
	}
	rewritten := *locURL
	rewritten.Scheme = ideURL.Scheme
	rewritten.Host = ideURL.Host
	return rewritten.String(), true
}

type codeServerAuthRoundTripper struct {
	svc  *Service
	base http.RoundTripper
}

func (rt *codeServerAuthRoundTripper) RoundTrip(req *http.Request) (*http.Response, error) {
	resp, err := rt.base.RoundTrip(req)
	if err != nil || !isCodeServerAuthReject(resp) {
		return resp, err
	}
	stale := requestCookieValue(req, codeServerSessionCookieName)
	fresh := rt.svc.refreshGuestAuthCookie(req.Context(), stale)
	if fresh == "" || fresh == stale {
		return resp, nil
	}
	if req.Body != nil && req.Body != http.NoBody && req.GetBody == nil {
		return resp, nil
	}
	_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
	_ = resp.Body.Close()

	retryReq := req.Clone(req.Context())
	if req.GetBody != nil {
		body, bodyErr := req.GetBody()
		if bodyErr != nil {
			return nil, bodyErr
		}
		retryReq.Body = body
	}
	retryReq.Header.Del("Cookie")
	retryReq.AddCookie(&http.Cookie{
		Name:  codeServerSessionCookieName,
		Value: fresh,
	})
	return rt.base.RoundTrip(retryReq)
}

func isCodeServerAuthReject(resp *http.Response) bool {
	if resp == nil {
		return false
	}
	if resp.StatusCode == http.StatusUnauthorized {
		return true
	}
	if resp.StatusCode == http.StatusFound {
		return isCodeServerLoginLocation(resp.Header.Get("Location"))
	}
	return false
}

func isCodeServerLoginLocation(loc string) bool {
	trimmed := strings.TrimSpace(loc)
	if trimmed == "" {
		return false
	}
	if idx := strings.IndexByte(trimmed, '?'); idx >= 0 {
		trimmed = trimmed[:idx]
	}
	return trimmed == "/login" || trimmed == "./login" || strings.HasSuffix(trimmed, "/login")
}

func requestCookieValue(req *http.Request, name string) string {
	if req == nil {
		return ""
	}
	ck, err := req.Cookie(name)
	if err != nil {
		return ""
	}
	return ck.Value
}

func (s *Service) exchangeGatewayUpstreamTicket(ctx context.Context, upstreamOrigin, upstreamTicketURL string) (*http.Cookie, error) {
	parsedOrigin, err := url.Parse(upstreamOrigin)
	if err != nil || parsedOrigin.Scheme != "http" || parsedOrigin.Hostname() != "localhost" || parsedOrigin.Port() == "" {
		return nil, errors.New("invalid upstream IDE origin")
	}
	parsedTicket, err := url.Parse(upstreamTicketURL)
	if err != nil || parsedTicket.Scheme+"://"+parsedTicket.Host != parsedOrigin.Scheme+"://"+parsedOrigin.Host || parsedTicket.User != nil {
		return nil, errors.New("upstream IDE ticket origin mismatch")
	}
	reqCtx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, upstreamTicketURL, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Origin", upstreamOrigin)

	client := &http.Client{
		Timeout:   5 * time.Second,
		Transport: s.relayTransport,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusFound && resp.StatusCode != http.StatusOK {
		return nil, errors.New("upstream IDE ticket rejected")
	}
	for _, ck := range resp.Cookies() {
		if strings.HasPrefix(ck.Name, "cage_ide_session") && ck.Value != "" {
			return &http.Cookie{Name: ck.Name, Value: ck.Value}, nil
		}
	}
	return nil, errors.New("upstream IDE did not issue a session cookie")
}

func rewriteFrameAncestorsCSP(existing, wbOrigin, ideOrigin string) string {
	var allowed []string
	if wbOrigin != "" {
		allowed = append(allowed, wbOrigin)
	}
	if ideOrigin != "" && ideOrigin != wbOrigin {
		allowed = append(allowed, ideOrigin)
	}
	if len(allowed) == 0 {
		allowed = []string{"'self'"}
	}
	directive := "frame-ancestors " + strings.Join(allowed, " ")
	if strings.TrimSpace(existing) == "" {
		return directive
	}
	parts := strings.Split(existing, ";")
	kept := make([]string, 0, len(parts)+1)
	for _, part := range parts {
		trimmed := strings.TrimSpace(part)
		if trimmed == "" {
			continue
		}
		lower := strings.ToLower(trimmed)
		if lower == "frame-ancestors" || strings.HasPrefix(lower, "frame-ancestors ") {
			continue
		}
		kept = append(kept, trimmed)
	}
	kept = append(kept, directive)
	return strings.Join(kept, "; ")
}

func isHTMLContentType(ct string) bool {
	ct = strings.ToLower(strings.TrimSpace(ct))
	if idx := strings.IndexByte(ct, ';'); idx >= 0 {
		ct = strings.TrimSpace(ct[:idx])
	}
	return ct == "text/html"
}

func injectPureCSSIntoResponse(resp *http.Response) error {
	origBody := resp.Body
	if origBody == nil {
		return nil
	}
	buf, err := io.ReadAll(io.LimitReader(origBody, maxHTMLInject+1))
	if err != nil {
		_ = origBody.Close()
		return err
	}
	if len(buf) > maxHTMLInject {
		// Pass through unmodified without buffering more into memory.
		resp.Body = struct {
			io.Reader
			io.Closer
		}{
			Reader: io.MultiReader(bytes.NewReader(buf), origBody),
			Closer: origBody,
		}
		return nil
	}
	_ = origBody.Close()

	updated, changed := injectPureCSSLink(buf)
	if !changed {
		updated = buf
	}
	resp.Body = io.NopCloser(bytes.NewReader(updated))
	resp.ContentLength = int64(len(updated))
	resp.Header.Set("Content-Length", strconv.Itoa(len(updated)))
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	return nil
}

func injectPureCSSLink(html []byte) ([]byte, bool) {
	if bytes.Contains(html, []byte(pureCSSPath)) {
		return html, false
	}
	injected := pureCSSLinkTag + chromeScriptTag
	lower := bytes.ToLower(html)
	idx := bytes.Index(lower, []byte("</head>"))
	if idx >= 0 {
		out := make([]byte, 0, len(html)+len(injected)+1)
		out = append(out, html[:idx]...)
		out = append(out, injected...)
		out = append(out, html[idx:]...)
		return out, true
	}
	idx = bytes.Index(lower, []byte("</body>"))
	if idx >= 0 {
		out := make([]byte, 0, len(html)+len(injected)+1)
		out = append(out, html[:idx]...)
		out = append(out, injected...)
		out = append(out, html[idx:]...)
		return out, true
	}
	return html, false
}

func rewriteChromeJSParentOriginResponse(resp *http.Response, wbOrigin string) error {
	origBody := resp.Body
	if origBody == nil {
		return nil
	}
	encoding := strings.ToLower(strings.TrimSpace(resp.Header.Get("Content-Encoding")))
	var (
		reader     io.Reader = origBody
		decompClos io.Closer
	)
	switch encoding {
	case "", "identity":
	case "gzip":
		gr, err := gzip.NewReader(origBody)
		if err != nil {
			_ = origBody.Close()
			return err
		}
		reader = gr
		decompClos = gr
	case "deflate":
		zr, err := zlib.NewReader(origBody)
		if err != nil {
			_ = origBody.Close()
			return err
		}
		reader = zr
		decompClos = zr
	default:
		return nil
	}

	buf, err := io.ReadAll(io.LimitReader(reader, maxChromeJSRewrite+1))
	if err != nil {
		if decompClos != nil {
			_ = decompClos.Close()
		}
		_ = origBody.Close()
		return err
	}
	if len(buf) > maxChromeJSRewrite {
		if decompClos != nil {
			_ = decompClos.Close()
			_ = origBody.Close()
			return errors.New("upstream chrome.js exceeds rewrite size limit")
		}
		resp.Body = struct {
			io.Reader
			io.Closer
		}{
			Reader: io.MultiReader(bytes.NewReader(buf), origBody),
			Closer: origBody,
		}
		return nil
	}
	if decompClos != nil {
		if closeErr := decompClos.Close(); closeErr != nil {
			_ = origBody.Close()
			return closeErr
		}
	}
	_ = origBody.Close()

	updated, _ := replaceChromeJSParentOrigin(buf, wbOrigin)
	resp.Body = io.NopCloser(bytes.NewReader(updated))
	resp.ContentLength = int64(len(updated))
	resp.Header.Set("Content-Length", strconv.Itoa(len(updated)))
	resp.Header.Del("Content-Encoding")
	resp.Header.Del("Transfer-Encoding")
	return nil
}

func replaceChromeJSParentOrigin(js []byte, wbOrigin string) ([]byte, bool) {
	loc := chromeJSParentOriginPattern.FindSubmatchIndex(js)
	if loc == nil {
		return js, false
	}
	quoted := strconv.Quote(wbOrigin)
	out := make([]byte, 0, len(js)+len(quoted))
	out = append(out, js[:loc[3]]...)
	out = append(out, quoted...)
	out = append(out, js[loc[4]:]...)
	return out, true
}

func writeIDEError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	w.Header().Set("Cross-Origin-Resource-Policy", "same-origin")
	w.WriteHeader(status)
	_, _ = io.WriteString(w, `{"code":`+strconv.Quote(code)+`,"error":`+strconv.Quote(message)+`}`)
}
