import { createContext, type ReactNode, useContext } from "react";
import { ToneButton } from "./components/tone";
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
      <ToneButton
        variant="link"
        size="xs"
        className="safety-checklist-link ms-2 h-auto shrink-0 p-0 whitespace-nowrap"
        onClick={openChecklist}
      >
        查看检查清单
      </ToneButton>
    </>
  );
}
