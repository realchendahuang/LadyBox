import { create } from "zustand";

export type ConfirmDialogResult = boolean | "secondary";

export interface ConfirmDialogOptions {
  title: string;
  body: string;
  confirm: string;
  cancel?: string;
  secondary?: string;
  pendingLabel?: string;
  danger?: boolean;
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
  action?: "create" | "edit" | "remove";
}

export interface TransferDialogState {
  text: string;
  message: string;
}

export interface QuittingDialogState {
  error: string;
}

export type SafetyCenterTab = "overview" | "checks";

export interface OverlayStoreState {
  toast: string;
  dialog: ConfirmDialogState | null;
  projectDialog: ProjectDialogState | null;
  transfer: TransferDialogState | null;
  details: boolean;
  safetyOpen: boolean;
  safetyTab: SafetyCenterTab;
  quitting: QuittingDialogState | null;

  notify: (message: string) => void;
  clearToast: () => void;
  confirm: (options: ConfirmDialogOptions) => Promise<ConfirmDialogResult>;
  finishDialog: (value: ConfirmDialogResult) => Promise<void>;
  setDialog: (dialog: ConfirmDialogState | null) => void;
  openProjectDialog: (path?: string, action?: "create" | "edit" | "remove") => void;
  closeProjectDialog: () => void;
  openTransfer: (transfer: TransferDialogState) => void;
  updateTransferText: (text: string) => void;
  closeTransfer: () => void;
  setDetails: (open: boolean) => void;
  setSafetyOpen: (open: boolean) => void;
  setSafetyTab: (tab: SafetyCenterTab) => void;
  openSafetyCenter: (tab?: SafetyCenterTab) => void;
  setQuitting: (quitting: QuittingDialogState | null) => void;
  reset: () => void;
}

export const useOverlayStore = create<OverlayStoreState>()((set, get) => ({
  toast: "",
  dialog: null,
  projectDialog: null,
  transfer: null,
  details: false,
  safetyOpen: false,
  safetyTab: "overview",
  quitting: null,

  notify: (toast) => set({ toast }),
  clearToast: () => set({ toast: "" }),

  confirm: (options) =>
    new Promise<ConfirmDialogResult>((resolve) => {
      const previous = get().dialog;
      set({
        dialog: {
          ...options,
          pending: false,
          error: "",
          resolve,
        },
      });
      previous?.resolve(false);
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
        if (get().dialog?.resolve === current.resolve) {
          set({ dialog: { ...current, pending: false, error: message } });
        }
        return;
      }
    }

    if (get().dialog?.resolve === current.resolve) {
      set({ dialog: null });
    }
    current.resolve(value);
  },

  setDialog: (dialog) => set({ dialog }),

  openProjectDialog: (path = "", action) =>
    set({ projectDialog: action ? { path, action } : { path } }),
  closeProjectDialog: () => set({ projectDialog: null }),

  openTransfer: (transfer) => set({ transfer }),
  updateTransferText: (text) =>
    set((state) => (state.transfer ? { transfer: { ...state.transfer, text } } : state)),
  closeTransfer: () => set({ transfer: null }),

  setDetails: (details) => set({ details }),
  setSafetyOpen: (safetyOpen) =>
    set((state) => ({
      safetyOpen,
      safetyTab: safetyOpen ? state.safetyTab : "overview",
    })),
  setSafetyTab: (safetyTab) => set({ safetyTab }),
  openSafetyCenter: (tab = "overview") => set({ safetyOpen: true, safetyTab: tab }),
  setQuitting: (quitting) => set({ quitting }),

  reset: () => {
    const previous = get().dialog;
    set({
      toast: "",
      dialog: null,
      projectDialog: null,
      transfer: null,
      details: false,
      safetyOpen: false,
      safetyTab: "overview",
      quitting: null,
    });
    previous?.resolve(false);
  },
}));
