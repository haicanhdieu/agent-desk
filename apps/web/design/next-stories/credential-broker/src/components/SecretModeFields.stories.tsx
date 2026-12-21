import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { fn } from 'storybook/test';
import { envGatewayNpm } from '../mocks';
import { draftOf, emptySecretModeDraft, SecretModeFields, type SecretModeFieldsProps } from './SecretModeFields';

/** Holds the draft so the cards, chips and checkboxes respond. */
function Controlled(props: SecretModeFieldsProps) {
  const [value, setValue] = useState(props.value);
  return (
    <SecretModeFields
      {...props}
      value={value}
      onChange={(v) => {
        setValue(v);
        props.onChange(v);
      }}
    />
  );
}

const meta = {
  title: 'Next/credential-broker/Components/SecretModeFields',
  component: SecretModeFields,
  parameters: { layout: 'padded' },
  args: { value: emptySecretModeDraft, onChange: fn() },
  render: (args) => <Controlled {...args} />,
  decorators: [
    (S) => (
      <div style={{ maxWidth: 720 }}>
        <S />
      </div>
    ),
  ],
} satisfies Meta<typeof SecretModeFields>;
export default meta;
type Story = StoryObj<typeof meta>;

/** Gateway picked: hosts, "Send it as" Header with its name and prefix, two methods ticked. */
export const Gateway: Story = { args: { value: draftOf('gateway', envGatewayNpm) } };
export const SetupOnly: Story = { args: { value: draftOf('setup_only') } };
export const Exposed: Story = { args: { value: draftOf('exposed') } };
/** Owner only, the reader is not an org owner: the Exposed card is disabled with its reason. */
export const ExposedDisabled: Story = {
  args: { exposedDisabled: { reason: 'Only an organization owner can add an exposed secret.' } },
};
/** Nothing picked yet on submit. */
export const Errors: Story = { args: { errors: { mode: 'Pick how runs get this secret.' } } };
/** Gateway with no host and the query shape without its parameter name. */
export const GatewayErrors: Story = {
  args: {
    value: { ...draftOf('gateway'), attachKind: 'query' },
    errors: { hosts: 'Add at least one host.', param: 'Enter a parameter name.' },
  },
};
export const GatewayBasic: Story = {
  args: { value: { ...draftOf('gateway', envGatewayNpm), attachKind: 'basic', username: 'ci-bot' } },
};
