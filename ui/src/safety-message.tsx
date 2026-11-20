import { createContext, type ReactNode, useContext } from "react";
import { BTN_TEXT } from "./panel-helpers";
import { isSafetyCheckMessage } from "./safety-state";

export const SafetyChecklistContext = createContext<(() => void) | null>(null);

export interface SafetyMessageProps {
  message?: string | null;
}

/** Renders an error/status message with a direct shortcut to open the safety checklist when relevant. */
export function SafetyMessage({ message }: SafetyMessageProps): ReactNode {
  const openChecklist = useContext(SafetyChecklistContext);
  if (!openChecklist || !message || !isSafetyCheckMessage(message)) {
    return message ?? null;
  }
  return (
    <>
      <span className="safety-message-text overflow-hidden text-ellipsis">{message}</span>
      <button
        type="button"
        className={`${BTN_TEXT} safety-checklist-link ms-2 shrink-0 whitespace-nowrap`}
        onClick={openChecklist}
      >
        查看检查清单
      </button>
    </>
  );
}
