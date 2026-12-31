import { useGT } from "gt-react";
import { CheckIcon } from "lucide-react";
import { useId } from "react";
import { SettingsRow } from "../settings/settingsLayout";
import { useSessionTabsStore } from "./sessionTabsStore";
import "./sessionTabs.css";

export function LayoutModePicker() {
  const gt = useGT();
  const name = useId();
  const layout = useSessionTabsStore((state) => state.layoutMode);
  const setLayout = useSessionTabsStore((state) => state.setLayoutMode);
  const title = gt`Layout`;
  return (
    <SettingsRow
      title={title}
      devicePreference
      description={gt`Show sessions as tabs or as a list in the sidebar`}
      control={
        <div
          role="radiogroup"
          aria-label={title}
          className="grid w-[270px] max-w-full grid-cols-2 gap-2.5"
        >
          {(["tabs", "sidebar"] as const).map((mode) => (
            <label key={mode} data-layout-choice="">
              <input
                className="sr-only"
                type="radio"
                role="radio"
                name={name}
                value={mode}
                checked={layout === mode}
                aria-checked={layout === mode}
                onChange={() => setLayout(mode)}
              />
              <span aria-hidden data-layout-preview="" data-mode={mode}>
                <span>
                  <i />
                  <i />
                  <i />
                </span>
              </span>
              {mode === "tabs" ? gt`Tabs` : gt`Sidebar`}
              {layout === mode && (
                <span className="absolute end-1.5 top-1.5 grid size-4 place-items-center rounded-full bg-primary text-primary-foreground">
                  <CheckIcon aria-hidden size={11} strokeWidth={3} />
                </span>
              )}
            </label>
          ))}
        </div>
      }
    />
  );
}
