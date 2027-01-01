export const style = `
*{box-sizing:border-box}body{margin:0;background:#f8f8f5;color:#20221f;font:15px/1.5 system-ui,sans-serif}
main{width:min(980px,92%);margin:auto}header,section,aside{display:flex;align-items:center;justify-content:space-between;gap:12px}
header{height:80px;border-bottom:1px solid #dedfd9;color:#63685f;font-size:13px}
strong{font-size:21px;letter-spacing:-.7px;color:#1b201c}strong:before{content:"";display:inline-block;width:19px;height:19px;background:#ff721e;border-radius:50% 45% 50% 50%;margin-right:8px;box-shadow:4px -9px 0 -6px #357355}
section{margin:44px 0 28px}h1{font-size:clamp(26px,4vw,36px);letter-spacing:-.05em;line-height:1.15;margin:0 0 7px}
p,footer,article span,summary{color:#626761}p{margin:3px 0;overflow-wrap:anywhere}
a{display:inline-block;font-weight:600;text-align:center;text-decoration:none;color:#222;border:1px solid #d5d6d1;padding:10px 15px;border-radius:9px;font-size:14px;background:white;white-space:nowrap}
a:hover{border-color:#e56616}.list{background:white;border:1px solid #dedfd9;border-radius:16px;overflow:hidden}
aside{background:#f1f2ed;font-weight:600;padding:14px 24px;font-size:14px}aside span{color:#246143}
article,.empty{border-top:1px solid #e4e6df;padding:22px 24px}
.row{display:grid;grid-template-columns:2fr 1.2fr 1.25fr auto;align-items:center;gap:16px}
.row a{background:#242824;color:white}.row a:hover{background:#444940}
b{font-size:17px;overflow-wrap:anywhere}small{margin-left:9px;color:#9e4007;background:#fff0df;padding:2px 6px;border-radius:5px}
article span{display:block;font-size:13px;margin-bottom:4px}time{font-variant-numeric:tabular-nums}summary{cursor:pointer;font-size:13px;width:fit-content;padding:6px 0}summary:hover{color:#9e4007}
dl{background:#f7f8f5;padding:12px;margin:0}dt{font-weight:600;font-size:13px}dd,code{font:14px/1.6 monospace;overflow-wrap:anywhere}dd{margin:0 0 9px}footer{margin:22px 0;font-size:13px}
.production{margin-bottom:20px}.live{display:flex;align-items:center;gap:12px 32px;flex-wrap:wrap}.live a{margin-left:auto}
.action{margin-top:8px}.action summary,button{font:600 14px system-ui;cursor:pointer;border-radius:8px;padding:11px 16px}
.action summary{color:#863405;background:#fff2e6;list-style:none;border:1px solid #f4caa7}.action summary:hover{background:#ffe5cb}
.action[open] summary:after{content:" · Cancel"}
form{margin-top:12px}form dl{margin:10px 0}button{border:none;background:#a53c06;color:white}button:hover{background:#7a2c04}
.connect,.result{margin:0 0 24px;padding:24px;border:1px solid #dedfd9;border-radius:16px;background:#fff}
.connect h2{margin:0 0 5px;font-size:22px;letter-spacing:-.03em;line-height:1.2}.connect p{max-width:62ch}.connect p+p{margin-top:7px}
.import-fields{display:grid;grid-template-columns:2fr 1fr auto;align-items:end;gap:12px;margin:19px 0}
.import-fields label{min-width:0;font-size:14px;font-weight:600}.import-fields input{display:block;width:100%;margin-top:5px;border:1px solid #adafa7;border-radius:8px;padding:10px 12px;color:#20221f;font:inherit;font-weight:400;background:#fff}
.import-fields button{min-height:43px}.secondary{display:inline-block;background:#fff;color:#252924;border:1px solid #d5d6d1}.secondary:hover{background:#f8f8f5;border-color:#e56616}
.example{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-top:16px;padding-top:14px;border-top:1px solid #e4e6df}.example form{margin:0}.example p{font-size:14px}.example-label{font-size:14px;letter-spacing:0}.example-label:before{content:none}
.result{margin-top:28px}.result p{margin-bottom:16px}.result dl{margin:18px 0}.result dd:last-child{margin-bottom:0}.links{display:flex;gap:10px;flex-wrap:wrap}.primary{background:#a53c06;color:white;border-color:#a53c06}.primary:hover{background:#7a2c04}
:where(a,button,input,summary):focus-visible{outline:2px solid #a53c06;outline-offset:3px}
@media(max-width:680px){.connect,.result{padding:16px}.import-fields{grid-template-columns:1fr;gap:11px}.example{flex-wrap:wrap}.example form,.example button{width:100%}.result{margin-top:20px}}
@media(max-width:680px){.live a{margin-left:0}section{align-items:flex-start;margin:30px 0 20px}section p{font-size:14px}.row{grid-template-columns:1fr 1fr}.row div:first-child,.row a{grid-column:1/-1}article,aside{padding:16px}header{height:64px}a{padding:10px}summary{padding-top:12px}}
.list h2{margin:0;font-size:16px;letter-spacing:-.02em}
.list aside span{font-size:13px;font-weight:500;color:#505951}
.production.list{border-color:#1d322d;background:#1d322d;color:#fff}
.production.list aside{background:transparent;padding:19px 24px 0}
.production.list aside span,.production.list article span,.production.list p{color:#c4d2cc}
.production.list article{border:0;padding-top:16px}
.production.list summary:not(.action summary){color:#e0eae4}
.production.list dl{background:#122521;border-radius:8px}
.production.list .action form{border-top:1px solid #536963;padding-top:16px}
.production.list .action summary{background:transparent;color:#fff;border-color:#789289}
.production.list :focus-visible{outline-color:#ffc18b}
.health,.review span{display:inline-flex;align-items:center;gap:8px;font-size:13px;font-weight:500;margin:0}
.health:before,.review span:before{content:"";width:7px;height:7px;flex-shrink:0;border-radius:50%;background:#939d96}
.health:before{background:#b3beb9}.review .verified{color:#236047}.review .verified:before{background:#339968}
.review .pending{color:#874212}.review .pending:before{background:#e67c2e}
.review{display:flex;flex-wrap:wrap;gap:6px 22px;margin-top:12px}
.repair,.receipt p{overflow-wrap:anywhere;font-size:14px;margin:9px 0}
.list article{display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:0 12px}
.list article>*{grid-column:1/-1;min-width:0}
.list article>.action:not([open]){grid-column:2;grid-row:auto;margin:0}
.list article>.action:not([open]) summary{margin-left:auto}
.list article>details:not(.action,[open]):has(+.action:not([open])){grid-column:1;margin:0}
.list article:has(.action) .row,.list article:has(.action) .live{margin-bottom:6px}
.list .action,.list .receipt,.list .lineage{margin-top:8px}
.list article:has(.action:not([open])) .review{margin-bottom:12px}
.list summary{font-size:14px}
.list .action summary{font-size:14px}
.list .receipt dl,.list .lineage dl{border-radius:8px}
.add{margin:0 0 16px}.add summary{color:#8f390d;font-size:14px;font-weight:600;padding:10px 0}
.add[open] summary{margin-bottom:6px}
.row>*{min-width:0}
.history{margin-top:20px}
@media(min-width:681px){.history .row{grid-template-columns:2fr 1.2fr 1.25fr}}
@media(max-width:680px){
  .production.list aside{padding:16px 16px 0}.live{gap:14px 22px}.live a{margin-left:auto}
  .review{margin-top:16px;gap:6px 14px}.list article{display:block}.list .action summary{display:block}
  .list article>.action:not([open]) summary{margin-left:0}
  .list article>.action:not([open]){margin-top:10px}
  .list .action summary{padding:11px 16px}.list summary{padding:10px 0}
  section{gap:10px}.list article:has(.action:not([open])) .review{margin-bottom:0}
}
`;
