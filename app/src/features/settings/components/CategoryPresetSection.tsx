import { useState } from "react";
import { settingsTexts } from "../settingsTexts";
import { validateCategoryPreset } from "../settingsModel";

interface Props {
  options: string[];
  busy: boolean;
  onAdd(name: string): Promise<{ ok: true } | { ok: false; message: string }>;
  onRemove(index: number): void;
}

/** 常用任务分类：新增/编辑任务时以标签形式一键填入。 */
export default function CategoryPresetSection({ options, busy, onAdd, onRemove }: Props) {
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const locked = busy || submitting;

  const submit = async () => {
    if (locked) return;
    const check = validateCategoryPreset(draft, options);
    if (!check.ok) {
      setError(check.error);
      return;
    }
    setSubmitting(true);
    try {
      const result = await onAdd(check.value);
      if (!result.ok) {
        setError(result.message);
        return;
      }
      setDraft("");
      setError(null);
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="settings-stack">
      <span className="settings-row-hint">{settingsTexts.categoryHint}</span>
      <div className="settings-chip-list">
        {options.map((item, index) => (
          <span className="settings-chip" key={`${item}-${index}`}>
            <span className="settings-chip-label" title={item}>{item}</span>
            <button
              className="settings-chip-remove"
              type="button"
              disabled={locked}
              data-unavailable={locked || undefined}
              aria-label={`${settingsTexts.remove} ${item}`}
              title={settingsTexts.remove}
              onClick={() => onRemove(index)}
            >
              ×
            </button>
          </span>
        ))}
        {options.length === 0 && <span className="settings-row-hint">{settingsTexts.categoryEmpty}</span>}
      </div>
      <form
        className="settings-inline-editor"
        onSubmit={(event) => {
          event.preventDefault();
          void submit();
        }}
      >
        <div className="settings-inline-grid">
          <label className="settings-field">
            <span className="settings-row-hint">分类名</span>
            <input
              className={`settings-input${error ? " error" : ""}`}
              value={draft}
              placeholder={settingsTexts.categoryPlaceholder}
              maxLength={24}
              disabled={locked}
              onChange={(event) => {
                setDraft(event.target.value);
                setError(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  setDraft("");
                  setError(null);
                }
              }}
            />
          </label>
        </div>
        {error && <span className="settings-field-error">{error}</span>}
        <div className="settings-inline-actions">
          <button className="settings-button primary" type="submit" disabled={locked || !draft.trim()}>
            {settingsTexts.categoryAdd}
          </button>
        </div>
      </form>
    </div>
  );
}
