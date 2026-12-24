import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { fn } from 'storybook/test';
import { envGatewayNpm } from '../mocks';
import {
  draftOf,
  emptySecretModeDraft,
  SecretModeFields,
  validateSecretMode,
  type SecretModeDraft,
  type SecretModeFieldsProps,
} from './SecretModeFields';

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
  title: 'Components/SecretModeFields',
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

/** A filled-in Gateway form on one choice, Methods closed. */
const gateway = (over: Partial<SecretModeDraft>): SecretModeDraft => ({
  ...draftOf('gateway'),
  hosts: ['api.abc.com'],
  ...over,
});
/** A draft with the messages a submit would show under its fields. */
const refused = (value: SecretModeDraft) => ({ value, errors: validateSecretMode(value) ?? {} });

/** Gateway picked: a saved site on Bearer token, two methods ticked, so Methods is open. */
export const Gateway: Story = { args: { name: 'NPM_TOKEN', value: draftOf('gateway', envGatewayNpm) } };
/** Gateway just picked for a new secret: no site or name yet, Bearer token, Methods closed. */
export const GatewayNew: Story = { args: { value: draftOf('gateway') } };
export const GatewayApiKey: Story = { args: { name: 'ABC_TOKEN', value: gateway({ choice: 'apikey' }) } };
export const GatewayBasic: Story = {
  args: { name: 'ABC_TOKEN', value: gateway({ choice: 'basic', username: 'deploy-bot' }) },
};
export const GatewayUrlParameter: Story = { args: { name: 'ABC_TOKEN', value: gateway({ choice: 'query' }) } };
export const GatewayCustom: Story = {
  args: { name: 'ABC_TOKEN', value: gateway({ choice: 'custom', header: 'X-Abc-Auth', scheme: 'Token' }) },
};
export const SetupOnly: Story = { args: { value: draftOf('setup_only') } };
export const Exposed: Story = { args: { value: draftOf('exposed') } };
/** Owner only, the reader is not an org owner: the Exposed card is disabled with its reason. */
export const ExposedDisabled: Story = {
  args: { exposedDisabled: { reason: 'Only an organization owner can add an exposed secret.' } },
};
/** Nothing picked yet on submit. */
export const Errors: Story = { args: { errors: { mode: 'Pick how runs get this secret.' } } };
/** Gateway with no site and the URL parameter choice without its parameter name. */
export const GatewayErrors: Story = { args: refused(gateway({ hosts: [], choice: 'query', param: '' })) };
/** Basic auth with a user name a run could not use. */
export const GatewayBasicErrors: Story = { args: refused(gateway({ choice: 'basic', username: 'deploy:bot' })) };
/** Custom with no header name and a prefix that is too long. */
export const GatewayCustomErrors: Story = {
  args: refused(gateway({ choice: 'custom', scheme: 'x'.repeat(32) })),
};
