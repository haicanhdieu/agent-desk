/* Project Connections and the new Repository and board sections (docs/superpowers/specs/2026-12-09-project-scoped-github-app-design.md).
   The screens are the drawn boards (ProjectConnections*, DeskAgentConnection*) shown inside the live shell, reached at
   #/o/<org>/p/<project>/desk/connections and #/o/<org>/p/<project>/desk/agent?tab=github. This file only wires the clicks of the
   flow from one board to the next, so the flow can be walked without the Scenario / state control. Tokens and helpers of
   the prototype only; no new dependency. */
(function () {
  'use strict';
  const AD = window.AD;

  // board -> [button text (optionally "@card name"), target board]. A click on that control opens the target board.
  const FLOW = {
    ProjectConnections: [['Connect@GitHub', 'ProjectConnectionsConnectMethod'], ['Actions for GitHub connection', 'ProjectConnectionsRowMenu'], ['Actions for Jira connection', 'ProjectConnectionsRowMenu']],
    ProjectConnectionsEmpty: [['Connect@GitHub', 'ProjectConnectionsConnectMethod']],
    ProjectConnectionsRowMenu: [['Disconnect', 'ProjectConnectionsDisconnect'], ['Reconnect', 'ProjectConnectionsReconnectFields']],
    ProjectConnectionsNeedsReconnect: [['Reconnect', 'ProjectConnectionsReconnectFields']],
    ProjectConnectionsConnectMethod: [['Continue', 'ProjectConnectionsConnectFields']],
    ProjectConnectionsConnectFields: [['Choose file', 'ProjectConnectionsConnectFilePicked'], ['Continue to GitHub', 'ProjectConnectionsConnectFieldErrors']],
    ProjectConnectionsConnectFieldErrors: [['Choose file', 'ProjectConnectionsConnectFilePicked'], ['Continue to GitHub', 'ProjectConnectionsConnectKeyMismatch']],
    ProjectConnectionsConnectKeyMismatch: [['Choose file', 'ProjectConnectionsConnectFilePicked'], ['Continue to GitHub', 'ProjectConnectionsConnectFormError']],
    ProjectConnectionsConnectFilePicked: [['Continue to GitHub', 'ProjectConnectionsConnectRedirecting']],
    ProjectConnectionsConnectFormError: [['Continue to GitHub', 'ProjectConnectionsConnectRedirecting']],
    ProjectConnectionsReconnectFields: [['Continue to GitHub', 'ProjectConnectionsConnectFieldErrors']],
    ProjectConnectionsDisconnect: [['Disconnect', 'ProjectConnectionsDisconnecting']],
    ProjectConnectionsDisconnecting: [['Disconnecting…', 'ProjectConnectionsDisconnectRefused']],
    ProjectConnectionsDisconnectRepository: [['Disconnect', 'ProjectConnectionsDisconnecting']],
    ProjectConnectionsDisconnectBoard: [['Disconnect', 'ProjectConnectionsDisconnecting']],
    ProjectConnectionsDisconnectNotUsed: [['Disconnect', 'ProjectConnectionsDisconnecting']],
    DeskAgentConnectionNotSet: [['Save repository', null]],
    DeskAgentConnectionPickerSelected: [['Save repository', 'DeskAgentConnectionSaving']],
    DeskAgentConnectionSaving: [['Saving…', 'DeskAgentConnectionRepositoryOnly']],
    DeskAgentConnectionRepositoryOnly: [['Change', 'DeskAgentConnectionChanging'], ['Clear', 'DeskAgentConnectionClearConfirm']],
    DeskAgentConnectionBoardOnly: [['Change', 'DeskAgentConnectionChanging'], ['Clear', 'DeskAgentConnectionClearBoardConfirm']],
    DeskAgentConnectionChanging: [['Save repository', 'DeskAgentConnectionSaveRefused']],
    DeskAgentConnectionClearConfirm: [['Clear@dialog', 'DeskAgentConnectionClearing']],
    DeskAgentConnectionClearing: [['Clearing…', 'DeskAgentConnectionClearRefused']],
    DeskAgentConnectionWebhookPending: [['Switch to polling', 'DeskAgentConnectionRepositoryOnly']],
    DeskAgentConnectionWebhookRegisterAgain: [['Register again', 'DeskAgentConnectionWebhookPending'], ['Switch to polling', 'DeskAgentConnectionRepositoryOnly']],
  };
  const NEW_RB = /^DeskAgentConnection(NoPlugins|NotSet|Picker|Saving|RepositoryOnly|BoardOnly|Changing|SaveRefused|Clear|WebhookPending|WebhookRegisterAgain)/;

  const text = (el) => (el.getAttribute('aria-label') || el.textContent || '').trim();
  function target(root, label, inDialog) {
    const [txt, card] = label.split('@');
    const scope = inDialog || card === 'dialog' ? AD.$$('.overlay', root) : [root];
    for (const sc of scope) {
      for (const b of AD.$$('button, label.btn', sc)) {
        if (b.disabled || text(b) !== txt) continue;
        if (card && card !== 'dialog') { const li = b.closest('li'); if (!li || !li.textContent.includes(card)) continue; }
        if (card === 'dialog' && !b.closest('.overlay')) continue;
        if (!card && !inDialog && b.closest('.overlay') && AD.$('.overlay', root)) continue;
        return b;
      }
    }
    return null;
  }

  const base = AD.enhanceBoard;
  AD.enhanceBoard = function (root, name) {
    base(root, name);
    if (!name) return;
    const flow = FLOW[name];
    if (flow) {
      flow.forEach(([label, to]) => {
        if (!to) return;
        const dlg = !!AD.$('.overlay', root);
        let b = target(root, label, false);
        if (!b && dlg) b = target(root, label, true);
        if (!b) return;
        const r = AD.boardRoute(to);
        if (/^DeskAgentConnection/.test(to)) r.q = Object.assign({ tab: 'github' }, r.q);
        b.setAttribute('data-act', 'go');
        b.setAttribute('data-href', AD.href(r.path, r.q));
      });
    }
    // Dialog Cancel on a Connections or Repository and board snapshot returns to the page's default board.
    if (/^ProjectConnections/.test(name) || NEW_RB.test(name)) {
      AD.$$('.overlay .d-f .btn.ghost', root).forEach((b) => {
        if (b.disabled || text(b) !== 'Cancel') return;
        b.setAttribute('data-act', 'go');
        const r = AD.boardRoute(/^ProjectConnections/.test(name) ? 'ProjectConnections' : 'DeskAgentConnectionRepositoryOnly');
        if (!/^ProjectConnections/.test(name)) r.q = Object.assign({ tab: 'github' }, r.q);
        b.setAttribute('data-href', AD.href(r.path, r.q));
      });
      // "Back to Connections" and "Open Connections" are plain links drawn as board links; they resolve through fixLinks.
    }
  };
})();
