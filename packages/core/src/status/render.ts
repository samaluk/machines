import { needsAttention, overall, type Check, type Report } from "./checks.js";

const escape = (value: string) =>
  value.replace(
    /[&<>"']/g,
    character =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[character]!,
  );
const withCode = (value: string) =>
  escape(value).replace(/`([^`]+)`/g, (_, code: string) => `<code>${code}</code>`);
const steps = (item: Check) =>
  item.fix
    .split("\n")
    .map(step => step.trim())
    .filter(Boolean);

/** Terminal summary: what needs attention, how to fix it, then informational reminders. */
export const renderText = (report: Report) => {
  const lines = [`Checked ${report.checkedAt}. Older than 45 minutes is unknown, not healthy.`, ""];
  for (const snapshot of report.hosts) {
    const issues = snapshot.checks.filter(needsAttention).map(item => item.name);
    const versions =
      Object.entries(snapshot.versions)
        .map(([name, value]) => `${name} ${value}`)
        .join(", ") || "versions unknown";
    lines.push(
      `${snapshot.host}: ${overall(snapshot) === "ok" ? "OK" : "CHECK"} · ${versions} · ${issues.join(", ") || "nothing needs attention"}`,
    );
  }
  for (const snapshot of report.hosts) {
    for (const item of snapshot.checks.filter(needsAttention)) {
      lines.push("", `${snapshot.host} · ${item.name}: ${item.detail}`);
      steps(item).forEach((step, index) => lines.push(`  ${index + 1}. ${step}`));
      if (item.action) lines.push(`  Inspect: ${item.action}`);
    }
  }
  const reminders = report.hosts.flatMap(snapshot =>
    snapshot.checks
      .filter(item => item.state === "info")
      .map(item => ({ host: snapshot.host, item })),
  );
  if (reminders.length) {
    lines.push("", "Review reminders (informational, not failures):");
    for (const { host, item } of reminders)
      lines.push(
        `  ${host} · ${item.name}: ${item.detail}${item.action ? ` Review: ${item.action}` : ""}`,
      );
  }
  return lines.join("\n");
};

const fixBlock = (item: Check) => {
  const list = steps(item);
  return list.length
    ? `<div class="fix"><span>How to fix</span><ol>${list.map(step => `<li>${withCode(step)}</li>`).join("")}</ol></div>`
    : "";
};

const summary = (report: Report) => {
  const items = report.hosts.flatMap(snapshot =>
    snapshot.checks.filter(needsAttention).map(item => ({ host: snapshot.host, item })),
  );
  if (!items.length)
    return `<section id="attention" class="summary clear"><h2>Nothing needs attention</h2><p>All monitored checks are healthy.</p></section>`;
  const entries = items
    .map(
      ({ host, item }) =>
        `<li><div class="what"><span class="badge ${item.state}">${item.state}</span><strong>${escape(host)} · ${escape(item.name)}</strong></div>` +
        `<p>${escape(item.detail)}</p>${fixBlock(item)}${item.action ? `<p class="inspect">Inspect: <code>${escape(item.action)}</code></p>` : ""}</li>`,
    )
    .join("");
  return `<section id="attention" class="summary"><h2>Needs attention · ${items.length}</h2><ol class="issues">${entries}</ol></section>`;
};

/** Self-contained dashboard page. `#attention` focuses the summary and filters to problems. */
export const renderHtml = (report: Report) => {
  const cards = report.hosts
    .map(snapshot => {
      const rows = snapshot.checks
        .map(
          item =>
            `<li data-state="${item.state}"><span class="badge ${item.state}">${item.state}</span><div><strong>${escape(item.name)}</strong>` +
            `<p>${escape(item.detail)}</p>${needsAttention(item) ? fixBlock(item) : ""}${item.action ? `<code>${escape(item.action)}</code>` : ""}</div></li>`,
        )
        .join("");
      const trend = [...snapshot.recent]
        .sort((a, b) => a.startedAt.localeCompare(b.startedAt))
        .map(
          record =>
            `<span class="run ${record.status === "ok" ? "ok" : "attention"}" title="${escape(record.startedAt)} · ${escape(record.status)}"></span>`,
        )
        .join("");
      const versions =
        Object.entries(snapshot.versions)
          .map(([name, value]) => `${escape(name)} ${escape(value)}`)
          .join(" · ") || "versions unknown";
      return (
        `<section><header><h2>${escape(snapshot.host)}</h2><span class="badge ${overall(snapshot)}">${overall(snapshot)}</span></header><p>${versions}</p>` +
        `<ul>${rows}</ul><h3>Recorded applies · past 24 hours</h3><div class="trend">${trend || "No recorded runs"}</div></section>`
      );
    })
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Machine health</title><style>
:root{font-family:var(--font-sans,system-ui);color:var(--foreground,#e4e7ec);color-scheme:light dark}body{margin:0}main{max-width:1100px;margin:auto;padding:0 16px}h1{font-size:30px;margin:8px 0}p{color:var(--muted-foreground,#8995a7);margin:6px 0 12px;line-height:1.5}header{display:flex;align-items:center;justify-content:space-between;gap:12px}h2{font-size:22px;margin:0}h3{font-size:13px;font-weight:500;margin-top:24px}button{padding:9px 12px;border-radius:var(--radius,8px);border:1px solid var(--border,#343c49);background:var(--secondary,#202836);color:inherit;cursor:pointer}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(min(100%,320px),1fr));gap:16px;margin-top:18px}section{padding:20px;background:var(--card,#18202c);border-radius:var(--radius,12px);border:1px solid var(--border,#343c49)}ul{list-style:none;padding:0;margin:18px 0}li{display:flex;align-items:start;gap:10px;margin:14px 0}li p{font-size:13px;margin:3px 0}code{display:block;font-size:11px;overflow-wrap:anywhere;color:var(--foreground,#e4e7ec)}.badge{font-size:11px;text-transform:uppercase;letter-spacing:.04em;padding:4px 7px;border-radius:5px;white-space:nowrap}.ok{background:color-mix(in srgb,var(--success,#30be91) 18%,transparent);color:var(--success,#30be91)}.attention{background:color-mix(in srgb,var(--warning,#e6b45e) 18%,transparent);color:var(--warning,#e6b45e)}.unknown{background:var(--secondary,#202836);color:var(--muted-foreground,#8995a7)}.info{background:color-mix(in srgb,var(--info,#6daaff) 18%,transparent);color:var(--info,#6daaff)}.trend{display:flex;gap:3px;flex-wrap:wrap;min-height:20px}.run{width:7px;height:20px;border-radius:2px;background:currentColor}#freshness{padding:12px 0;font-weight:600}footer{margin:20px 0;font-size:13px;color:var(--muted-foreground,#8995a7)}.issues-only li[data-state="ok"],.issues-only li[data-state="info"]{display:none}
.summary{margin-top:18px;border-color:color-mix(in srgb,var(--warning,#e6b45e) 55%,var(--border,#343c49))}.summary.clear{border-color:color-mix(in srgb,var(--success,#30be91) 55%,var(--border,#343c49))}.issues{list-style:none;padding:0;margin:14px 0 0;display:grid;gap:18px}.issues>li{display:block;margin:0;padding-top:14px;border-top:1px solid var(--border,#343c49)}.issues>li:first-child{border-top:0;padding-top:0}.what{display:flex;align-items:center;gap:10px}.fix{margin:8px 0}.fix span{font-size:12px;font-weight:600;letter-spacing:.03em;text-transform:uppercase;color:var(--warning,#e6b45e)}.fix ol{list-style:decimal;margin:6px 0 0;padding-left:20px}.fix li{display:list-item;margin:4px 0;font-size:13px;line-height:1.5}.fix code,.inspect code{display:inline;font-size:12px;padding:1px 4px;border-radius:4px;background:var(--secondary,#202836)}.inspect{font-size:13px}
</style></head><body><main><header><div><h1>Machine health</h1><p>Declarative setup · observed state, not assumed success</p></div><button id="filter" aria-pressed="false">Only attention</button></header><div id="freshness"></div><p>Checked ${escape(report.checkedAt)} · refreshes on the apply schedule while this machine is awake</p>${summary(report)}<div class="grid">${cards}</div><footer>Snapshot only: reopen this file after a refresh. No credentials or task output are copied here.</footer></main><script>
const checkedAt=${JSON.stringify(report.checkedAt)};
function updateFreshness(){const minutes=Math.floor((Date.now()-Date.parse(checkedAt))/60000);const label=document.getElementById('freshness');label.textContent=minutes>45?'STALE — health is unknown; refresh before trusting this snapshot':'Snapshot age: '+Math.max(0,minutes)+' minutes';label.className=minutes>45?'attention':'ok';}updateFreshness();setInterval(updateFreshness,60000);
const filter=document.getElementById('filter');function setFilter(enabled){filter.setAttribute('aria-pressed',String(enabled));document.querySelector('.grid').classList.toggle('issues-only',enabled);filter.textContent=enabled?'Show all checks':'Only attention';}
filter.addEventListener('click',function(){setFilter(this.getAttribute('aria-pressed')!=='true');});
if(location.hash==='#attention'){setFilter(true);document.getElementById('attention').scrollIntoView();}
</script></body></html>`;
};
