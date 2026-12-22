import type { Approval } from "../lib/api";

export function ApprovalPreviewRows({
  rows,
  isFriendSend,
  topicId,
  onSelectTopic,
}: {
  rows: NonNullable<Approval["preview"]>;
  isFriendSend?: boolean;
  topicId?: string;
  onSelectTopic?: (topicId: string) => void;
}) {
  if (rows.length === 0) return null;
  return (
    <div className="inline-apr-kv">
      {rows.map((row, idx) => {
        // Backend friend.send preview contract order:
        // [0] device, [1] target cat, [2] source topic, [3] plain-text draft.
        const isDraftRow = Boolean(isFriendSend && idx === 3);
        const isSourceTopicRow = Boolean(isFriendSend && idx === 2 && onSelectTopic && topicId);
        return (
          <div className="inline-apr-kv-row" key={`${row.label}-${idx}`}>
            <span className="inline-apr-kv-k">{row.label}</span>
            <span className="inline-apr-kv-v">
              {isDraftRow ? (
                <pre className="inline-apr-draft">{row.value}</pre>
              ) : isSourceTopicRow ? (
                <button
                  type="button"
                  className="inline-apr-topic-link"
                  onClick={() => onSelectTopic!(topicId!)}
                >
                  {row.value}
                </button>
              ) : row.mono ? (
                <span className="inline-apr-mono">{row.value}</span>
              ) : (
                row.value
              )}
            </span>
          </div>
        );
      })}
    </div>
  );
}
