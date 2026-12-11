import { useRef, type KeyboardEvent } from 'react';
import styles from './Form.module.css';

export interface SegmentedControlProps<T extends string> {
  value: T;
  /** `disabled` keeps the option in view and focusable (`aria-disabled`) but not pickable; `aria-describedby` says why. */
  options: { value: T; label: string; disabled?: boolean; 'aria-describedby'?: string }[];
  onChange(v: T): void;
  'aria-label'?: string;
  'aria-labelledby'?: string;
  'aria-describedby'?: string;
  'aria-invalid'?: boolean;
}

/** Looks off but stays focusable. Inline because Form.module.css has no rule for it yet. */
const disabledStyle = { opacity: 0.55, cursor: 'not-allowed' } as const;

export function SegmentedControl<T extends string>({ value, options, onChange, ...aria }: SegmentedControlProps<T>) {
  const refs = useRef<Array<HTMLButtonElement | null>>([]);
  const found = options.findIndex((o) => o.value === value);
  const current = found === -1 ? 0 : found;

  // Step from `from` by `dir` to the next option that is not disabled, wrapping round; stays put when none is.
  const step = (from: number, dir: 1 | -1) => {
    const n = options.length;
    for (let k = 1; k <= n; k += 1) {
      const i = (((from + dir * k) % n) + n) % n;
      if (!options[i].disabled) return i;
    }
    return from;
  };

  const move = (i: number) => {
    onChange(options[i].value);
    refs.current[i]?.focus();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (options.length === 0) return;
    const first = options.findIndex((o) => !o.disabled);
    const last = options.map((o) => !o.disabled).lastIndexOf(true);
    const keys: Record<string, number> = {
      ArrowRight: step(current, 1),
      ArrowDown: step(current, 1),
      ArrowLeft: step(current, -1),
      ArrowUp: step(current, -1),
      Home: first,
      End: last,
    };
    if (!(e.key in keys)) return;
    e.preventDefault();
    if (keys[e.key] !== -1) move(keys[e.key]);
  };

  return (
    <div role="radiogroup" className={styles.seg} onKeyDown={onKeyDown} {...aria}>
      {options.map((o, i) => (
        <button
          key={o.value}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="radio"
          aria-checked={i === found}
          // A disabled option stays focusable, so its reason (aria-describedby) can be read.
          aria-disabled={o.disabled ? true : undefined}
          aria-describedby={o['aria-describedby']}
          tabIndex={i === current ? 0 : -1}
          className={i === found ? styles.on : undefined}
          style={o.disabled ? disabledStyle : undefined}
          onClick={() => {
            if (!o.disabled) onChange(o.value);
          }}
        >
          {o.label}
        </button>
      ))}
    </div>
  );
}
