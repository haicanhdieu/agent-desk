import type { Meta, StoryObj } from '@storybook/react-vite';
import { TicketRef } from './TicketRef';
import { PR_STATES } from './tokens';
import { page } from './foundations.shared';

const github = { displayName: 'GitHub', changeRequestLabel: 'Pull request' };
const gitlab = { displayName: 'GitLab', changeRequestLabel: 'Merge request' };
const fakeBoard = { displayName: 'Fake Board', changeRequestLabel: 'Change request' };
const jira = { displayName: 'Jira', changeRequestLabel: 'Change request' };

function Gallery() {
  return (
    <div style={page}>
      <h1>Ticket refs</h1>
      <p>The ref is shown as the provider gives it. The accessible name adds the provider's word for it.</p>
      <section className="row" style={{ gap: 16 }}>
        <TicketRef refText="#148" kind="issue" provider={github} />
        <TicketRef refText="#148" kind="pr" provider={github} />
        <TicketRef refText="!5" kind="pr" provider={gitlab} />
        <TicketRef refText="FB-12" kind="issue" provider={fakeBoard} />
        <TicketRef refText="ABC-12" kind="issue" provider={jira} />
      </section>
      <section className="row" style={{ gap: 16 }}>
        <TicketRef refText="#148" kind="pr" provider={github} href="https://github.com/acme/billing/pull/148" />
        <TicketRef
          refText="!5"
          kind="pr"
          provider={gitlab}
          href="https://gitlab.example.com/acme/billing/-/merge_requests/5"
        />
        <TicketRef refText="FB-12" kind="issue" provider={fakeBoard} href="https://board.example.com/FB-12" />
        <TicketRef refText="ABC-12" kind="issue" provider={jira} href="" />
      </section>
      <section className="row" style={{ gap: 16 }}>
        {PR_STATES.map((s) => (
          <TicketRef key={s} refText="!5" kind="pr" provider={gitlab} prState={s} />
        ))}
      </section>
    </div>
  );
}

const meta = {
  title: 'Primitives/Ticket refs',
  component: Gallery,
} satisfies Meta<typeof Gallery>;
export default meta;
type Story = StoryObj<typeof meta>;

export const Variants: Story = {};
