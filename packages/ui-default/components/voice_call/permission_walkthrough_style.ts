// The same illustrations are rendered in the lesson tab and in separate call windows.
export const permissionWalkthroughStyle = `
.pg-walkthrough,.pg-steps{color:#18364a;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;text-align:left}
.pg-walkthrough,.pg-walkthrough *,.pg-steps,.pg-steps *{box-sizing:border-box}
dialog.pg-walkthrough{position:fixed;inset:0;margin:auto;width:min(680px,calc(100vw - 24px));max-width:100%;height:fit-content;max-height:calc(100vh - 24px);max-height:calc(100dvh - 24px);border:1px solid #cfdbdf;border-radius:20px;padding:0;background:white;box-shadow:0 18px 70px #09283b40;overflow:hidden;color-scheme:light}
dialog.pg-walkthrough[open]{display:flex;flex-direction:column}
.pg-walkthrough::backdrop{background:#102a3d7a}
.pg-content{overflow:auto;overscroll-behavior:contain;padding:24px 24px 16px;min-height:0}
.pg-heading{color:#18364a;margin:0;font-size:clamp(20px,3vw,25px);font-weight:750;line-height:1.35;letter-spacing:0}
.pg-heading:focus{outline:0}
.pg-intro,.pg-note{color:#48606b;font-size:14px;line-height:1.55;margin:6px 0 16px}
.pg-note{margin:13px 0 0}
ol.pg-steps{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(152px,100%),1fr));align-items:stretch;gap:8px;margin:0;padding:0;list-style:none}
.pg-step{display:flex;flex-flow:column;align-items:stretch;gap:7px;min-width:0;margin:0;padding:10px;border-radius:12px;border:1px solid #d8e5e5;background:#f7fbfb;line-height:1.4}
.pg-step-head{display:flex;align-items:center;gap:6px}
.pg-number{display:inline-grid;place-items:center;flex:none;border-radius:50%;height:21px;width:21px;font-size:12px;font-weight:750;background:#156462;color:white}
.pg-step-title{color:#163c41;font-size:14px;font-weight:700;line-height:1.4}
.pg-scene{position:relative;display:grid;align-content:center;height:68px;min-width:0;padding:8px 12px 12px;border-radius:8px;overflow:hidden;background:#22394a;user-select:none}
.pg-surface{display:flex;align-items:center;justify-content:center;gap:7px;color:#eaf4fa;white-space:nowrap;line-height:1.25}
.pg-muted,.pg-target{padding:4px 7px;border-radius:5px;font:600 11px/1.4 system-ui,sans-serif}
.pg-muted{background:#41576a;color:#eff6fa}
.pg-target{display:inline-flex;align-items:center;justify-content:center;position:relative;color:#103c39;background:#b8f2dd;box-shadow:0 0 0 2px #75c9b1}
.pg-finger{position:absolute;bottom:-15px;right:-7px;font:19px/1 "Apple Color Emoji","Segoe UI Emoji","Noto Color Emoji",sans-serif;transform:rotate(-28deg);filter:drop-shadow(0 1px 1px #11283890)}
.pg-scene--screen .pg-target{padding:3px;background:#e6f9ff;flex-direction:column;color:#203f53;font-size:9px}
.pg-monitor{display:block;width:62px;height:29px;border:2px solid #41637a;border-radius:3px;overflow:hidden;background:#b9e4ee}
.pg-desktop{display:block;width:100%;height:100%;background:radial-gradient(circle at 70% 26%,#fff4bc 0 7%,transparent 8%),linear-gradient(145deg,transparent 54%,#549284 55%),linear-gradient(40deg,#748fc3 44%,transparent 45%),#b9e4ee}
.pg-scene--share .pg-surface{align-self:end;justify-content:flex-end}
.pg-scene--allow .pg-surface{flex-direction:column;gap:3px}
.pg-scene--allow .pg-target,.pg-scene--allow .pg-muted{padding:2px 10px}
.pg-scene--device .pg-surface{min-width:0;justify-content:flex-start}
.pg-scene--device .pg-target{flex:none}
.pg-device-icon{font-size:13px;margin-right:3px}
.pg-address{min-width:0;overflow:hidden;color:#c8d9e1;font-size:10px}
p.pg-instruction{margin:0;color:#405961;font-size:12px;font-weight:400;line-height:1.55}
.pg-preview{margin-top:12px;border-top:1px solid #e0e8eb;padding-top:10px}
.pg-preview[hidden]{display:none}
.pg-preview summary{color:#28596a;font-size:13px;font-weight:600;cursor:pointer}
.pg-preview-device h3{margin:12px 0 6px;color:#193c49;font:700 14px/1.4 system-ui,sans-serif}
.pg-footer{display:flex;flex:none;justify-content:flex-end;gap:8px;align-items:center;flex-wrap:wrap;border-top:1px solid #e1e9e9;background:#fafcfc;padding:12px 24px}
.pg-footer button{padding:8px 15px;min-height:40px;margin:0;border-radius:9px;font:650 14px/1.35 system-ui,sans-serif;cursor:pointer}
.pg-skip{color:#334d5b;background:white;border:1px solid #c6d7d9}
.pg-confirm{border:1px solid #12625e;background:#12645e;color:white}
.pg-footer button:focus-visible,.pg-preview summary:focus-visible{outline:3px solid #0071b9;outline-offset:2px}
.pg-waiting{position:fixed;z-index:2147483050;right:10px;top:12px;width:min(295px,calc(100vw - 20px));padding:10px;border:1px solid #bad2cd;border-radius:12px;background:#fff;color:#18364a;box-shadow:0 4px 20px #153d5029;font:650 14px/1.45 system-ui,sans-serif;pointer-events:none}
.pg-waiting ol.pg-steps{display:flex;flex-direction:column;gap:5px;margin-top:6px}
.pg-waiting .pg-step{display:grid;grid-template-columns:88px 1fr;align-items:center;gap:7px;padding:4px}
.pg-waiting .pg-scene{height:38px;grid-column:1;grid-row:1;padding:5px}
.pg-waiting .pg-step-head{grid-column:2;grid-row:1}
.pg-waiting .pg-muted,.pg-waiting .pg-instruction{display:none}
@media(max-width:650px){.pg-waiting{top:auto;bottom:6px}}
@media(max-width:515px){.pg-content{padding:16px}.pg-footer{padding:10px 16px}.pg-walkthrough ol.pg-steps{grid-template-columns:1fr}.pg-walkthrough .pg-step{display:grid;grid-template-columns:minmax(82px,.75fr) minmax(0,1fr);align-items:center}.pg-walkthrough .pg-step-head{grid-column:2;grid-row:1}.pg-walkthrough .pg-scene{grid-column:1;grid-row:1 / span 2}.pg-walkthrough p.pg-instruction{grid-column:2}.pg-walkthrough .pg-scene{padding:8px}.pg-walkthrough .pg-muted{padding:3px}}
`;
