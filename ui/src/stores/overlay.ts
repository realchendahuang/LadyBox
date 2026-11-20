import { create } from "zustand";

export type ConfirmDialogResult = boolean | "secondary";

export interface ConfirmDialogOptions {
  title: string;
  body: string;
  confirm: string;
  secondary?: string;
  pendingLabel?: string;
  anchor?: HTMLElement | null;
  submit?: () => Promise<void> | void;
}

export interface ConfirmDialogState extends ConfirmDialogOptions {
  pending: boolean;
  error: string;
  resolve: (result: ConfirmDialogResult) => void;
}

export interface ProjectDialogState {
  path?: string;
}

export interface RenameDialogState {
  id: string;
  title: string;
  session?: boolean;
}

export interface TransferDialogState {
  text: string;
  message: string;
}

export interface QuittingDialogState {
  error: string;
}

export interface TerminalChoiceState {
  path: string;
  anchor: HTMLElement | null;
}

export interface OverlayStoreState {
  toast: string;
  dialog: ConfirmDialogState | null;
  projectDialog: ProjectDialogState | null;
  rename: RenameDialogState | null;
  transfer: TransferDialogState | null;
  details: boolean;
  safetyOpen: boolean;
  quitting: QuittingDialogState | null;
  terminalChoice: TerminalChoiceState | null;

  notify: (message: string) => void;
  clearToast: () => void;
  confirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult>;
  finishDialog: (value: ConfirmDialogResult) => Promise<void>;
  setDialog: (dialog: ConfirmDialogState | null) => void;
  openProjectDialog: (path?: string) => void;
  closeProjectDialog: () => void;
  openRename: (rename: RenameDialogState) => void;
  updateRenameTitle: (title: string) => void;
  closeRename: () => void;
  openTransfer: (transfer: TransferDialogState) => void;
  updateTransferText: (text: string) => void;
  closeTransfer: () => void;
  setDetails: (open: boolean) => void;
  setSafetyOpen: (open: boolean) => void;
  setQuitting: (quitting: QuittingDialogState | null) => void;
  setTerminalChoice: (choice: TerminalChoiceState | null) => void;
  toggleTerminalChoice: (path: string, anchor: HTMLElement | null) => void;
  reset: () => void;
}

export const useOverlayStore = create<OverlayStoreState>()((set, get) => ({
  toast: "",
  dialog: null,
  projectDialog: null,
  rename: null,
  transfer: null,
  details: false,
  safetyOpen: false,
  quitting: null,
  terminalChoice: null,

  notify: (toast) => set({ toast }),
  clearToast: () => set({ toast: "" }),

  confirm: (options) =>
    new Promise<ConfirmDialogResult>((resolve) => {
      set({
        dialog: {
          ...options,
          pending: false,
          error: "",
          resolve,
        },
      });
    }),

  finishDialog: async (value) => {
    const current = get().dialog;
    if (!current || current.pending) return;

    if (value === true && current.submit) {
      set({ dialog: { ...current, pending: true, error: "" } });
      try {
        await current.submit();
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        set({ dialog: { ...current, pending: false, error: message } });
        return;
      }
    }

    set({ dialog: null });
    current.resolve(value);
  },

  setDialog: (dialog) => set({ dialog }),

  openProjectDialog: (path = "") => set({ projectDialog: { path } }),
  closeProjectDialog: () => set({ projectDialog: null }),

  openRename: (rename) => set({ rename }),
  updateRenameTitle: (title) =>
    set((state) => (state.rename ? { rename: { ...state.rename, title } } : state)),
  closeRename: () => set({ rename: null }),

  openTransfer: (transfer) => set({ transfer }),
  updateTransferText: (text) =>
    set((state) => (state.transfer ? { transfer: { ...state.transfer, text } } : state)),
  closeTransfer: () => set({ transfer: null }),

  setDetails: (details) => set({ details }),
  setSafetyOpen: (safetyOpen) => set({ safetyOpen }),
  setQuitting: (quitting) => set({ quitting }),
  setTerminalChoice: (terminalChoice) => set({ terminalChoice }),

  toggleTerminalChoice: (path, anchor) =>
    set((state) => ({
      terminalChoice: state.terminalChoice?.anchor === anchor ? null : { path, anchor },
    })),

  reset: () =>
    set({
      toast: "",
      dialog: null,
      projectDialog: null,
      rename: null,
      transfer: null,
      details: false,
      safetyOpen: false,
      quitting: null,
      terminalChoice: null,
    }),
}));
