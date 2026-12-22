import { z } from 'zod';
import { PluginError, type BoardPart, type PollResult, type TicketEvent } from '@agentdesk/plugin-sdk';
import { trelloPodAccess } from './pod-access';
import { boardSegment, cardShortId, type TrelloClient } from './client';

/** Actions read per poll: Trello's page size limit. Later ones are picked up as the cursor moves on. */
const MAX_ACTIONS = 1000;

export const BoardList = z.array(z.object({ id: z.string().min(1), name: z.string() }));

const ActionList = z.array(
  z.object({
    id: z.string().min(1),
    idMemberCreator: z.string().optional(),
    date: z.string(),
    data: z.object({ text: z.string().optional(), card: z.object({ idShort: z.number().int() }) }),
    memberCreator: z
      .object({ username: z.string().min(1) })
      .nullable()
      .optional(),
  }),
);

const Card = z.object({
  id: z.string().regex(/^[A-Za-z0-9]{1,64}$/),
  idShort: z.number().int(),
  name: z.string(),
  shortUrl: z.string(),
  labels: z.array(z.object({ name: z.string().optional(), color: z.string().nullable().optional() })),
});
const CreatedComment = z.object({ id: z.string().min(1) });

const CARD_FIELDS = 'id,idShort,name,shortUrl,labels';

export function createBoardPart(client: TrelloClient): BoardPart {
  async function card(auth: ReturnType<TrelloClient['authFor']>, boardPath: string, ref: string) {
    const res = await client.request(auth, 'GET', `/boards/${boardSegment(boardPath)}/cards/${cardShortId(ref)}`, {
      query: { fields: CARD_FIELDS },
    });
    return client.parse(Card, res.data);
  }

  return {
    async listBoards(ctx) {
      const res = await client.request(client.authFor(ctx), 'GET', '/members/me/boards', {
        query: { filter: 'open', fields: 'id,name,closed' },
      });
      // Trello does not count open cards per board in this call.
      return client.parse(BoardList, res.data).map((b) => ({ path: b.id, name: b.name, openTickets: null }));
    },

    async pollEvents(ctx, { boardPath, cursor }): Promise<PollResult> {
      const auth = client.authFor(ctx);
      const board = boardSegment(boardPath);
      let actions: z.infer<typeof ActionList>;
      try {
        const res = await client.request(auth, 'GET', `/boards/${board}/actions`, {
          query: {
            filter: 'commentCard',
            since: cursor.since,
            limit: MAX_ACTIONS,
            fields: 'id,idMemberCreator,date,data',
            memberCreator_fields: 'username',
          },
        });
        actions = client.parse(ActionList, res.data);
      } catch (e) {
        // A board the credential can no longer see means the access is gone.
        if (e instanceof PluginError && e.code === 'not_found' && e.upstreamStatus === 404) {
          throw new PluginError('reauth', { upstreamStatus: 404 });
        }
        throw e;
      }
      // Newest first with a hard limit: a full page means older comments in the window were not returned.
      if (actions.length >= MAX_ACTIONS)
        client.log.warn({ limit: MAX_ACTIONS }, 'poll hit the action limit; older comments may be missed');
      const since = Date.parse(cursor.since);
      const fresh = actions
        .map((a) => ({ a, at: Date.parse(a.date) }))
        .filter(({ at }) => Number.isFinite(at) && !(at < since))
        .sort((x, y) => x.at - y.at);
      const events: TicketEvent[] = fresh.map(({ a, at }) => ({
        deliveryId: `poll-${a.id}`,
        commentId: a.id,
        externalId: ctx.externalId,
        path: boardPath,
        ticketRef: String(a.data.card.idShort),
        ticketKind: 'issue',
        body: a.data.text ?? '',
        author: a.memberCreator?.username ?? 'unknown',
        ...(a.idMemberCreator && a.memberCreator ? { authorId: a.idMemberCreator } : {}),
        authorIsDesk: !!ctx.externalId && a.idMemberCreator === ctx.externalId,
        authorTrusted: true,
        createdAt: new Date(at).toISOString(),
      }));
      const last = fresh[fresh.length - 1];
      return {
        kind: 'events',
        events,
        cursor: { since: last && last.at > since ? new Date(last.at).toISOString() : cursor.since, etag: null },
      };
    },

    async getTicket(ctx, { boardPath, ref }) {
      const t = await card(client.authFor(ctx), boardPath, ref);
      return {
        ref: String(t.idShort),
        kind: 'issue',
        title: t.name,
        url: t.shortUrl,
        labels: t.labels.map((l) => ({ name: l.name || l.color || '', color: l.color ?? '' })),
        linkedRefs: [],
      };
    },

    async comment(ctx, { boardPath, ref, text }) {
      const auth = client.authFor(ctx);
      const found = await card(auth, boardPath, ref);
      const res = await client.request(auth, 'POST', `/cards/${found.id}/actions/comments`, { body: { text } });
      return { commentId: client.parse(CreatedComment, res.data).id };
    },

    /**
     * @deprecated The broker-off path only: with the broker on the pod gets `podAccess` placeholders and this is
     * ignored. Trello's token has no refresh secret, so nothing else leaves the host.
     */
    podEnv(ctx): Record<string, string> {
      const { apiKey, token } = ctx.credential;
      return apiKey && token ? { TRELLO_API_KEY: apiKey, TRELLO_TOKEN: token } : {};
    },

    async podAccess(ctx, { run }) {
      return trelloPodAccess(ctx, run);
    },
  };
}
