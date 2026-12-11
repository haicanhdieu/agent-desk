import { useState } from 'react';
import type { Meta, StoryObj } from '@storybook/react-vite';
import { SegmentedControl } from './SegmentedControl';

type Mode = 'webhook' | 'polling';

function Demo({ disabledWebhook, initial }: { disabledWebhook?: boolean; initial: Mode }) {
  const [value, setValue] = useState<Mode>(initial);
  return (
    <>
      <SegmentedControl<Mode>
        aria-label="Trigger mode"
        value={value}
        onChange={setValue}
        options={[
          disabledWebhook
            ? { value: 'webhook', label: 'Webhook', disabled: true, 'aria-describedby': 'why-off' }
            : { value: 'webhook', label: 'Webhook' },
          { value: 'polling', label: 'Polling' },
        ]}
      />
      <span id="why-off" hidden>
        Webhook is not ready.
      </span>
    </>
  );
}

const meta: Meta = { title: 'Primitives/SegmentedControl', parameters: { layout: 'padded' } };
export default meta;

export const Default: StoryObj = { render: () => <Demo initial="polling" /> };
/** An option can be disabled on its own: it stays focusable and described, and cannot be picked. */
export const OptionDisabled: StoryObj = { render: () => <Demo initial="polling" disabledWebhook /> };
/** The saved value is the disabled one: it shows as selected, and the other option can be picked. */
export const SelectedOptionDisabled: StoryObj = { render: () => <Demo initial="webhook" disabledWebhook /> };
