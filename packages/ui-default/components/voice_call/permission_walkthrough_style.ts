export const permissionWalkthroughStyle = `
.pg-steps{color:#18364a;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;text-align:left}
.pg-steps,.pg-steps *{box-sizing:border-box}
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
.pg-scene--allow .pg-surface{flex-direction:column;gap:3px}
.pg-scene--allow .pg-target,.pg-scene--allow .pg-muted{padding:2px 10px}
.pg-scene--device .pg-surface{min-width:0;justify-content:flex-start}
.pg-scene--device .pg-target{flex:none}
.pg-device-icon{font-size:13px;margin-right:3px}
.pg-address{min-width:0;overflow:hidden;color:#c8d9e1;font-size:10px}
p.pg-instruction{margin:0;color:#405961;font-size:12px;font-weight:400;line-height:1.55}
`;
