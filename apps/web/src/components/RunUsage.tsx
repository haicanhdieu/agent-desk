import { useEffect, useId, useRef, useState } from 'react';
import { Button, Icon } from '@/ds';
import type { RunUsageView } from '@/mocks/types';
import { Note } from './RunFacts';
import { Section } from './Section';
import styles from './RunUsage.module.css';
import sideStyles from './SidePanel.module.css';

export interface RunUsageProps {
  usage: RunUsageView;
  /** Start with the section open (default) or collapsed. */
  initialOpen?: boolean;
  /** Start with the Models table open (default) or collapsed. */
  initialModelsOpen?: boolean;
}

const ESTIMATE = 'Estimate at public API rates, whatever credential the run used.';
const FIXED = 'Costs are fixed when recorded, so later price changes do not change them.';
const BILL = 'Your provider bill may differ.';
const PARTIAL = 'Some usage is missing or had no price when recorded, so tokens or cost may be low.';

function Toggle({
  open,
  controls,
  titleId,
  onToggle,
}: {
  open: boolean;
  controls: string;
  titleId: string;
  onToggle(): void;
}) {
  const id = useId();
  return (
    <Button
      id={id}
      aria-labelledby={`${id} ${titleId}`}
      variant="ghost"
      size="sm"
      iconRight={open ? 'chevron-down' : 'chevron-right'}
      aria-expanded={open}
      aria-controls={controls}
      onClick={onToggle}
    >
      {open ? 'Hide' : 'Show'}
    </Button>
  );
}

/** Side panel section with a run's token usage, estimated cost and the models it used. Collapsible. */
export function RunUsage({ usage, initialOpen = true, initialModelsOpen = true }: RunUsageProps) {
  const [modelsOpen, setModelsOpen] = useState(initialModelsOpen);
  // What opened the tooltip, or false when it is closed. A tap-opened one does not close when the pointer leaves.
  const [tip, setTip] = useState<false | 'hover' | 'tap'>(false);
  const tipOpen = tip !== false;
  const tableId = useId();
  const modelsId = useId();
  const tipId = useId();
  const labelRef = useRef<HTMLElement>(null);
  // True between a touch pointerdown and its click or pointercancel (a scroll sends no click), so the emulated mouseenter/focus do not undo the tap's toggle.
  const touching = useRef(false);

  useEffect(() => {
    if (!tipOpen) return undefined;
    const onPointerDown = (e: PointerEvent) => {
      if (e.target instanceof Node && labelRef.current?.contains(e.target)) return;
      setTip(false);
    };
    // Capture phase, so this Escape closes only the tooltip and never also a drawer or dialog that holds the panel.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setTip(false);
    };
    document.addEventListener('pointerdown', onPointerDown);
    document.addEventListener('keydown', onKeyDown, true);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown);
      document.removeEventListener('keydown', onKeyDown, true);
    };
  }, [tipOpen]);

  if (usage.state === 'none') {
    return (
      <Section title="Usage" collapsible defaultOpen={initialOpen}>
        <Note tone="faint" size={13}>
          No usage data for this run.
        </Note>
      </Section>
    );
  }

  const note = [ESTIMATE, FIXED, ...(usage.priceDate ? [`Prices as of ${usage.priceDate}.`] : []), BILL].join(' ');
  return (
    <Section title="Usage" collapsible defaultOpen={initialOpen}>
      <dl className={styles.split}>
        <div className={styles.total}>
          <dt>
            Total tokens <span className={`faint ${styles.hint}`}>all tokens processed</span>
          </dt>
          <dd className="num">{usage.total}</dd>
        </div>
        <div>
          <dt>Input (uncached)</dt>
          <dd className="num">{usage.input}</dd>
        </div>
        <div>
          <dt>Cache read</dt>
          <dd className="num">{usage.cacheRead}</dd>
        </div>
        <div>
          <dt>Cache write</dt>
          <dd className="num">{usage.cacheWrite}</dd>
        </div>
        <div>
          <dt>Output</dt>
          <dd className="num">{usage.output}</dd>
          {usage.reasoning !== undefined && (
            <dd className={`faint ${styles.reasoning}`}>
              <span>of which reasoning</span>
              <span className="num">{usage.reasoning}</span>
            </dd>
          )}
        </div>
        <div className={styles.cost}>
          <dt
            ref={labelRef}
            onMouseEnter={() => !touching.current && setTip((t) => t || 'hover')}
            onMouseLeave={() => {
              // After a tap, the tap's scroll into view can move the page under a resting mouse pointer, which sends a leave.
              const midTouch = touching.current;
              setTip((t) => (t === 'tap' && !midTouch ? t : false));
            }}
          >
            Est. cost
            <button
              type="button"
              className={styles.info}
              aria-label="About estimated cost"
              aria-describedby={tipOpen ? tipId : undefined}
              onPointerDown={(e) => {
                touching.current = e.pointerType === 'touch';
                if (touching.current) setTip((t) => (t ? false : 'tap'));
              }}
              onPointerCancel={() => {
                touching.current = false;
              }}
              onClick={() => {
                touching.current = false;
              }}
              onFocus={() => !touching.current && setTip((t) => t || 'hover')}
              onBlur={() => {
                touching.current = false;
                setTip(false);
              }}
            >
              <Icon name="info" size={13} />
            </button>
            {tipOpen && (
              <div role="tooltip" id={tipId} className={styles.tooltip}>
                {note}
              </div>
            )}
          </dt>
          <dd className="num">
            {usage.atLeast && <span className={styles.atLeast}>at least </span>}
            {usage.cost}
          </dd>
        </div>
      </dl>
      {usage.partial && <Note>{PARTIAL}</Note>}
      <div className={`${sideStyles['sec-h']} ${styles['models-h']}`}>
        <span id={modelsId}>Models</span>
        <Toggle open={modelsOpen} controls={tableId} titleId={modelsId} onToggle={() => setModelsOpen((o) => !o)} />
      </div>
      <table id={tableId} className={styles.table} hidden={!modelsOpen}>
        <caption className="sr-only">Usage by model</caption>
        <thead>
          <tr>
            <th scope="col">Model</th>
            <th scope="col" className={styles.tokens}>
              Tokens
            </th>
            <th scope="col" className={styles.costCol}>
              Est. cost
            </th>
          </tr>
        </thead>
        <tbody>
          {usage.models.map((m, i) => (
            <tr key={`${i}:${m.name}`}>
              <th scope="row" title={m.name}>
                {m.name}
              </th>
              <td className="num">{m.tokens}</td>
              <td className="num">
                {m.unpriced ? (
                  <span className="faint" title="No price when this was recorded">
                    {m.cost}
                  </span>
                ) : (
                  m.cost
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </Section>
  );
}
