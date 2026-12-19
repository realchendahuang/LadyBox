import { useContext, useEffect, useRef } from "react";
import { SafetyChecklistContext } from "../safety-message";
import { isSafetyCheckMessage } from "../safety-state";
import { ToneToaster, toneToast } from "./tone";

export interface WorkbenchToastProps {
  message: string;
  onDismiss: () => void;
}

/**
 * Single Tone UI v1.3 toast host bridging `useOverlayStore` notifications and direct `toneToast`
 * calls into one unified `ToneToaster` viewport (with Safety Checklist shortcut action when relevant).
 */
export function WorkbenchToast({ message, onDismiss }: WorkbenchToastProps) {
  const openChecklist = useContext(SafetyChecklistContext);
  const activeToastIdRef = useRef<string | null>(null);
  const onDismissRef = useRef(onDismiss);
  onDismissRef.current = onDismiss;

  useEffect(() => {
    const prevId = activeToastIdRef.current;
    if (prevId) {
      toneToast.dismiss(prevId);
      activeToastIdRef.current = null;
    }
    if (!message) return undefined;

    const checklistAction =
      openChecklist && isSafetyCheckMessage(message)
        ? {
            label: "查看检查清单",
            onClick: () => {
              onDismissRef.current();
              openChecklist();
            },
          }
        : undefined;

    const id = toneToast({
      title: message,
      tone: "neutral",
      duration: 4500,
      action: checklistAction,
    });
    activeToastIdRef.current = id;

    return () => {
      if (activeToastIdRef.current === id) {
        toneToast.dismiss(id);
        activeToastIdRef.current = null;
      }
    };
  }, [message, openChecklist]);

  return <ToneToaster className="workbench-toast" />;
}
