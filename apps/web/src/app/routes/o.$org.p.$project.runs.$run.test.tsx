import { waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { ids } from '@/mocks/dto/ids';
import { availablePlugins } from '@/mocks/msw/plugins';
import { server } from '@/mocks/msw/node';
import { FakeXterm } from '@/test/fakeXterm';
import { renderRoute } from '@/test/renderRoute';

const P = ids.project.invoicerApi;

describe('run page terminal colour hint', () => {
  // Run 62 is live (idle) and its agent is OpenCode, whose manifest names palette entry 232. The manifest arrives
  // from its own request, so the terminal waits for it and opens once, already carrying the hint.
  it('opens the terminal once, with the remap, after the plugin query resolves', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let asked = false;
    server.use(
      http.get('*/api/projects/:projectId/available-plugins', async () => {
        asked = true;
        await gate;
        return HttpResponse.json(availablePlugins(ids.org.alice));
      }),
    );
    document.documentElement.style.setProperty('--term', '#0f1216');
    try {
      await renderRoute(`/o/alice/p/${P}/runs/62`);
      await waitFor(() => expect(asked).toBe(true));
      expect(FakeXterm.instances).toHaveLength(0);
      release();
      await waitFor(() => expect(FakeXterm.latest().options.theme?.['extendedAnsi']?.[216]).toBe('#0f1216'));
      expect(FakeXterm.instances).toHaveLength(1);
    } finally {
      document.documentElement.style.removeProperty('--term');
    }
  });
});
