import type { CaptainProfile } from "./captainTypes";
import { CompanionAvatar } from "./companionAvatars";

export function CaptainEmptyHero({ captain }: { readonly captain: CaptainProfile }) {
  return (
    <h1 className="flex w-full min-w-0 max-w-full items-center justify-center gap-2.5 px-3 pb-2 text-xl font-[560] tracking-[-0.025em] text-foreground">
      <CompanionAvatar face={captain.face} appearance={captain.appearance} size={22} />
      <span dir="auto" title={captain.name} className="min-w-0 truncate">
        {captain.name}
      </span>
    </h1>
  );
}
