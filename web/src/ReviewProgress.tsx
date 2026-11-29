import "./review.css";

export type ReviewFilter = "review-pending" | "approved" | "rejected";

type Props = {
  total: number;
  pending: number;
  approved: number;
  rejected: number;
  filter: string;
  busy: boolean;
  onFilter: (filter: ReviewFilter) => void;
};

export function ReviewProgress({ total, pending, approved, rejected, filter, busy, onFilter }: Props) {
  const reviewed = approved + rejected;
  const percent = total ? Math.round(reviewed / total * 100) : 0;
  return <section className="card review-progress" aria-label="資料集審核進度">
    <div className="review-progress-summary">
      <div><h2>審核進度</h2><span role="status">已審 {reviewed.toLocaleString()} / {total.toLocaleString()} 張</span></div>
      <progress aria-label="已審核比例" max={Math.max(total, 1)} value={reviewed} />
      <span className="review-progress-percent" aria-hidden="true">{percent}%</span>
    </div>
    <div className="review-scopes" role="group" aria-label="快速篩選審核狀態">
      {([
        ["review-pending", "待審查", pending],
        ["approved", "已核准", approved],
        ["rejected", "已退回", rejected],
      ] as const).map(([scope, label, count]) => <button
        key={scope} type="button" className={`review-scope ${scope}`} aria-pressed={filter === scope}
        disabled={busy} onClick={() => onFilter(scope)}
      ><span>{label}</span><strong>{count.toLocaleString()}</strong></button>)}
    </div>
  </section>;
}
