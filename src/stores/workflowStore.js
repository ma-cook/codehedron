import { create } from 'zustand';

/**
 * Workflow store — tracks LLM task tickets for the current space.
 * Tickets are synced across users via socket.io events emitted by
 * workflowService.js. The store is the source of truth for the UI;
 * the SQL backend is the durable source of truth for persistence.
 *
 * Ticket shape:
 * {
 *   id: string,
 *   spaceId: string,
 *   userId: string,
 *   userName: string,
 *   userPicture: string | null,
 *   promptPreview: string,
 *   promptFull: string,
 *   status: 'in_progress' | 'to_review' | 'committed' | 'merged' | 'rejected',
 *   filesTouched: string[],
 *   diffs: Array<{ filePath: string, original: string | null, proposed: string, action: string }>,
 *   createdAt: string,
 *   updatedAt: string,
 *   committedAt: string | null,
 * }
 */

// Shallow equality across all own enumerable keys — tickets are plain API
// JSON objects and the rows only render their scalar/array fields, so this
// is enough to detect real changes without a deep compare.
function ticketsEqual(a, b) {
  if (a === b) return true;
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((k) => a[k] === b[k]);
}

const useWorkflowStore = create((set, get) => ({
  tickets: [],
  selectedTicketId: null,
  isLoading: false,
  isModalOpen: false,
  autoAcceptEnabled: false,

  // Replace the whole ticket list (modal-open fetch, 15s plan-run poll),
  // merging by id: a ticket that is shallow-equal to its current object
  // keeps the existing reference so memoized rows skip re-rendering. A new
  // array is issued only when a ticket's contents, the list length, or the
  // order actually changed; otherwise the state is returned unchanged.
  setTickets: (tickets) =>
    set((state) => {
      const next = Array.isArray(tickets) ? tickets : [];
      const prevById = new Map();
      for (const t of state.tickets) prevById.set(t.id, t);
      const merged = next.map((incoming) => {
        const existing = prevById.get(incoming?.id);
        return existing && ticketsEqual(existing, incoming) ? existing : incoming;
      });
      const changed =
        merged.length !== state.tickets.length ||
        merged.some((t, i) => t !== state.tickets[i]);
      return changed ? { tickets: merged } : state;
    }),

  addTicket: (ticket) =>
    set((state) => {
      const exists = state.tickets.some((t) => t.id === ticket.id);
      if (exists) return state;
      return { tickets: [ticket, ...state.tickets] };
    }),

  updateTicket: (ticket) =>
    set((state) => ({
      tickets: state.tickets.map((t) => (t.id === ticket.id ? { ...t, ...ticket } : t)),
    })),

  removeTicket: (ticketId) =>
    set((state) => ({
      tickets: state.tickets.filter((t) => t.id !== ticketId),
      selectedTicketId: state.selectedTicketId === ticketId ? null : state.selectedTicketId,
    })),

  setSelectedTicketId: (id) => set({ selectedTicketId: id }),

  setIsLoading: (loading) => set({ isLoading: loading }),

  setModalOpen: (open) => set({ isModalOpen: open }),
  toggleModal: () => set((state) => ({ isModalOpen: !state.isModalOpen })),

  setAutoAcceptEnabled: (enabled) => set({ autoAcceptEnabled: enabled }),
  toggleAutoAccept: () => set((state) => ({ autoAcceptEnabled: !state.autoAcceptEnabled })),

  getTicketsByStatus: (status) => {
    const { tickets } = get();
    if (!status) return tickets;
    return tickets.filter((t) => t.status === status);
  },

  getActiveTickets: (excludeUserId) => {
    const { tickets } = get();
    return tickets.filter(
      (t) => t.status === 'in_progress' && t.userId !== excludeUserId
    );
  },

  getTicketById: (id) => {
    const { tickets } = get();
    return tickets.find((t) => t.id === id) || null;
  },
}));

export default useWorkflowStore;
