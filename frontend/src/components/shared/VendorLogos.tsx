// Brand marks for the EDR integrations. Transparent, trimmed 128px renders of
// the supplied artwork (src/assets/integrations), sized by the caller like the
// lucide icons they sit next to (e.g. `h-4 w-4`). Decorative: the adjacent
// label names the vendor, so alt is empty.

import cortexPng from '@/assets/integrations/cortex.png';
import cortexWebp from '@/assets/integrations/cortex.webp';
import crowdstrikePng from '@/assets/integrations/crowdstrike.png';
import crowdstrikeWebp from '@/assets/integrations/crowdstrike.webp';
import defenderPng from '@/assets/integrations/defender.png';
import defenderWebp from '@/assets/integrations/defender.webp';
import sentinelonePng from '@/assets/integrations/sentinelone.png';
import sentineloneWebp from '@/assets/integrations/sentinelone.webp';
import sophosPng from '@/assets/integrations/sophos.png';
import sophosWebp from '@/assets/integrations/sophos.webp';
import { cn } from '@/lib/utils';

interface LogoProps {
  className?: string;
}

function Logo({ png, webp, className, testId }: LogoProps & { png: string; webp: string; testId: string }) {
  return (
    <picture className="contents">
      <source srcSet={webp} type="image/webp" />
      <img
        src={png}
        alt=""
        aria-hidden="true"
        draggable={false}
        data-testid={testId}
        className={cn('inline-block shrink-0 object-contain', className)}
      />
    </picture>
  );
}

/** The Palo Alto Networks mark (simple-icons, CC0). */
export function CortexLogo({ className }: LogoProps) {
  return <Logo png={cortexPng} webp={cortexWebp} className={className} testId="cortex-logo" />;
}

export function CrowdStrikeLogo({ className }: LogoProps) {
  return <Logo png={crowdstrikePng} webp={crowdstrikeWebp} className={className} testId="crowdstrike-logo" />;
}

export function DefenderLogo({ className }: LogoProps) {
  return <Logo png={defenderPng} webp={defenderWebp} className={className} testId="defender-logo" />;
}

export function SentinelOneLogo({ className }: LogoProps) {
  return <Logo png={sentinelonePng} webp={sentineloneWebp} className={className} testId="sentinelone-logo" />;
}

export function SophosLogo({ className }: LogoProps) {
  return <Logo png={sophosPng} webp={sophosWebp} className={className} testId="sophos-logo" />;
}
