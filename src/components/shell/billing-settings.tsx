"use client";

import { useId, useState } from "react";
import { CalendarDays, Check, TrendingUp, Zap } from "lucide-react";
import { toast } from "sonner";
import useSWR from "swr";
import type { SubscriptionView, TrendRange, UsageView } from "@/lib/billing/presentation";
import "./billing-settings.css";

const number = new Intl.NumberFormat("zh-CN");
const date = new Intl.DateTimeFormat("zh-CN", { timeZone: "Asia/Shanghai", dateStyle: "medium" });
const dateTime = new Intl.DateTimeFormat("zh-CN", {
  timeZone: "Asia/Shanghai", dateStyle: "medium", timeStyle: "medium",
});

function ledgerTime(value: string) {
  return dateTime.format(new Date(value.includes("T") ? value : value.replace(" ", "T") + "Z"));
}

async function fetchBilling<T>(url: string): Promise<T> {
  const response = await fetch(url, { cache: "no-store" });
  if (!response.ok) throw new Error(response.status === 401 ? "请登录后查看计费信息" : "无法读取计费数据");
  return response.json() as Promise<T>;
}

function LoadState({ error, retry }: { error?: Error; retry: () => void }) {
  if (!error) return <p role="status">正在加载计费数据…</p>;
  return <div role="alert" className="bl2-cta">
    <p>{error.message}</p>
    <button type="button" className="bl2-btn ghost" onClick={retry}>重试</button>
  </div>;
}

function ContactCard({ contact }: { contact: SubscriptionView["contact"] }) {
  return <div className="bl2-cta">
    <div className="bl2-cta-icon"><Zap size={18} /></div>
    <div className="bl2-cta-tx">
      <h3>需要更多使用额度？</h3>
      <p>请联系产品团队申请额外 Credit。</p>
    </div>
    {contact.email && <div className="bl2-cta-acts">
      <a className="bl2-btn primary" href={`mailto:${contact.email}?subject=${encodeURIComponent(contact.subject)}`}>联系产品团队</a>
      <button className="bl2-btn ghost" type="button" onClick={async () => {
        try {
          await navigator.clipboard.writeText(contact.email!);
          toast.success("已复制邮箱");
        } catch { toast.error("复制失败"); }
      }}>复制邮箱</button>
    </div>}
  </div>;
}

export function SubscriptionSettings({ userId }: { userId?: string }) {
  const { data, error, mutate } = useSWR<SubscriptionView, Error>(userId ? ["/api/billing/subscription", userId] as const : null,
    ([url]) => fetchBilling(url));
  const plan = data?.plan;
  return <section id="st-panel-subscription" className="st-on bl2-page">
    <div className="st-phead"><h1 className="st-ptitle">订阅与额度</h1></div>
    {!userId ? <p>请登录后查看订阅信息。</p> : error || !data || !plan ? <LoadState error={error} retry={() => void mutate()} /> : <>
      <div className="bl2-hero">
        <div className="bl2-hero-top">
          <div className="bl2-hero-title">
            <h2>{plan.status === "active" ? plan.name : "免费赠送未开放"}</h2>
            {plan.status === "active" && plan.freeWindowUntil &&
              <span className="bl2-badge">免费窗口至 {date.format(new Date(plan.freeWindowUntil))}</span>}
          </div>
          <p>{plan.status === "active" ? "免费窗口内每账期自动赠送额度。" : "当前不自动赠送额度，已发放额度仍可使用。"}</p>
        </div>
        <div className="bl2-hero-quota">
          <div className="bl2-hero-main"><b>{number.format(plan.periodCredits)}</b><span>赠送 Credit / 账期</span></div>
          <div className="bl2-hero-eq"><b>≈ {number.format(plan.tokenEquivalent)} Token</b>
            <span>1 Credit = {number.format(plan.tokensPerCredit)} Token</span></div>
        </div>
        <div className="bl2-hero-perks">
          <div><Check />按实际模型用量折算</div>
          <div><Check />剩余额度可结转</div>
          <div><CalendarDays />账期 {data.period} · 上海时间</div>
          {plan.nextGrantAt && <div><CalendarDays />下次赠送 {date.format(new Date(plan.nextGrantAt))}</div>}
        </div>
      </div>
      <div className="bl2-keycard">
        <h2>AccessKey</h2>
        {data.accessKey.masked ? <div className="bl2-keyval"><code>{data.accessKey.masked}</code></div>
          : <p>尚未分配，领取额度或人工加额时会自动分配。</p>}
      </div>
      <ContactCard contact={data.contact} />
    </>}
  </section>;
}

const ranges: { key: TrendRange; label: string }[] = [
  { key: "7d", label: "近 7 天" }, { key: "30d", label: "近 30 天" }, { key: "period", label: "本账期" },
];

function TrendChart({ trend }: { trend: UsageView["trend"] }) {
  const fillId = useId();
  if (!trend.some(point => point.credits > 0)) return <p className="bl2-chart">此时间范围暂无消耗。</p>;
  const step = Math.max(1, Math.ceil(Math.max(...trend.map(point => point.credits)) / 3));
  const x = (i: number) => 52 + i * 550 / Math.max(1, trend.length - 1);
  const y = (credits: number) => 128 - credits / (step * 3) * 108;
  const line = trend.map((point, i) => `${x(i)},${y(point.credits)}`).join(" ");
  const area = `M ${x(0)} 128 L ${line} L ${x(trend.length - 1)} 128 Z`;
  const labelEvery = Math.ceil(trend.length / 6);
  return <div className="bl2-chart">
    <svg viewBox="0 0 640 155" role="img" aria-label="每日 Credit 消耗趋势">
      <defs><linearGradient id={fillId} x2="0" y2="1"><stop stopColor="#6d7cff" stopOpacity=".24" />
        <stop offset="100%" stopColor="#6d7cff" stopOpacity="0" /></linearGradient></defs>
      {[0, step, step * 2, step * 3].map(value => <g key={value}>
        <line x1="52" x2="602" y1={y(value)} y2={y(value)} stroke="currentColor" opacity=".15" />
        <text x="44" y={y(value) + 4} textAnchor="end" fontSize="10" fill="currentColor">{value}</text>
      </g>)}
      <path d={area} fill={`url(#${fillId})`} />
      <polyline points={line} fill="none" stroke="#6d7cff" strokeWidth="2" />
      {trend.map((point, i) => <g key={point.label}>
        <circle cx={x(i)} cy={y(point.credits)} r="3" fill="#6d7cff">
          <title>{point.label} · {number.format(point.credits)} Credit · {number.format(point.tokens)} Token</title>
        </circle>
        {i % labelEvery === 0 && <text x={x(i)} y="148" textAnchor="middle" fontSize="10" fill="currentColor">{point.label}</text>}
      </g>)}
    </svg>
  </div>;
}

const kinds: Record<string, string> = {
  usage: "模型消耗", period_free_grant: "账期赠送", manual_topup: "人工加额", refund: "退款",
};

function Ledger({ data }: { data: UsageView }) {
  const [expanded, setExpanded] = useState(false);
  if (!data.ledger.length) return <p className="bl2-detail">此时间范围暂无流水。</p>;
  return <div className="bl2-detail">
    <table><thead><tr><th>类型与时间</th><th>Token</th><th>Credit 变动</th><th>账面余额</th></tr></thead>
      <tbody>{data.ledger.slice(0, expanded ? 50 : 5).map(row => <tr key={row.id}>
        <td><div className="bl2-detail-req">{kinds[row.kind] ?? row.kind}</div><time>{ledgerTime(row.at)}</time></td>
        <td>{row.tokens == null ? "—" : number.format(row.tokens)}</td>
        <td>{row.deltaCredits > 0 ? "+" : ""}{number.format(row.deltaCredits)}</td>
        <td>{number.format(row.balanceAfter)}</td>
      </tr>)}</tbody>
    </table>
    {data.ledger.length > 5 && <button type="button" className="bl2-detail-more" aria-expanded={expanded}
      onClick={() => setExpanded(value => !value)}>{expanded ? "收起" : "查看更多"}</button>}
    {data.ledgerTruncated && <p>仅显示所选范围最近 50 条流水。</p>}
  </div>;
}

export function UsageSettings({ userId }: { userId?: string }) {
  const [range, setRange] = useState<TrendRange>("7d");
  const [tab, setTab] = useState<"chart" | "detail">("chart");
  const { data, error, mutate } = useSWR<UsageView, Error>(userId ? [`/api/billing/usage?range=${range}`, userId] as const : null,
    ([url]) => fetchBilling(url));
  return <section id="st-panel-usage" className="st-on bl2-page">
    <div className="st-phead"><h1 className="st-ptitle">用量</h1></div>
    {!userId ? <p>请登录后查看用量。</p> : error || !data ? <LoadState error={error} retry={() => void mutate()} /> : <>
      <div className="bl2-hero bl2-usage-hero">
        <div className="bl2-usage-top"><span>当前可用额度</span>
          <span className="bl2-period"><CalendarDays size={13} />{data.period}</span></div>
        <div className="bl2-usage-num"><b>{number.format(data.availableCredits)}</b><span>Credit</span></div>
        <div className="bl2-usage-eq"><span>约 {number.format(data.balanceTokens)} Token 可用</span>
          {data.accountStatus === "exhausted" && <em className="bl2-remain">额度不足</em>}</div>
        {data.usedPercent !== null && <div className="bl2-progress" role="progressbar" aria-label="本期 Credit 已使用"
          aria-valuemin={0} aria-valuemax={100} aria-valuenow={data.usedPercent}>
          <i style={{ width: `${data.usedPercent}%` }} /></div>}
        <div className="bl2-progress-legend">
          <span>账面余额 {number.format(data.balanceCredits)} Credit</span>
          <span>预占 {number.format(data.reservedCredits)} Credit</span>
        </div>
        {data.nextGrantAt && <div className="bl2-usage-foot"><CalendarDays size={13} />
          下次发放 {date.format(new Date(data.nextGrantAt))}</div>}
      </div>
      <div className="bl2-grid">
        {[["本期赠送", data.grantedCredits], ["人工加额", data.manualTopupCredits], ["本期消耗", data.usedCredits]].map(([label, value]) =>
          <div className="bl2-mini" key={label}><span>{label}</span><b>{number.format(Number(value))} Credit</b></div>)}
      </div>
      <div className="bl2-trend">
        <div className="bl2-trend-hd">
          <div className="bl2-tabs">
            <button type="button" className={tab === "chart" ? "on" : ""} aria-pressed={tab === "chart"}
              onClick={() => setTab("chart")}><TrendingUp size={15} />用量趋势</button>
            <button type="button" className={tab === "detail" ? "on" : ""} aria-pressed={tab === "detail"}
              onClick={() => setTab("detail")}>额度流水</button>
          </div>
          <div className="bl2-seg">{ranges.map(item => <button type="button" key={item.key}
            className={range === item.key ? "on" : ""} aria-pressed={range === item.key}
            onClick={() => setRange(item.key)}>{item.label}</button>)}</div>
        </div>
        {tab === "chart" ? <TrendChart trend={data.trend} /> : <Ledger key={range} data={data} />}
      </div>
      <ContactCard contact={data.contact} />
    </>}
  </section>;
}
