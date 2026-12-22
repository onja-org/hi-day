import { MapPin } from "@phosphor-icons/react";
import { locationLabel } from "@/lib/locationLabel";
import { mapLinkFor } from "@/lib/mapLinkFor";
import type { LocationStamp } from "@/types/timeEntry";

type EntryLocationLineProps = {
  start: LocationStamp | null | undefined;
  stop: LocationStamp | null | undefined;
};

/** Where a phone was when this entry's timer started and stopped. Each
 * place opens on a map. Renders nothing for an entry with no location. */
export function EntryLocationLine({ start, stop }: EntryLocationLineProps) {
  if (!start && !stop) return null;

  return (
    <span className="flex flex-wrap items-center gap-1 text-xs text-slate-900/60">
      <MapPin size={14} aria-hidden="true" />
      {start && <Place prefix="Started at" stamp={start} />}
      {start && stop && <span aria-hidden="true">·</span>}
      {stop && <Place prefix="Stopped at" stamp={stop} />}
    </span>
  );
}

function Place({ prefix, stamp }: { prefix: string; stamp: LocationStamp }) {
  return (
    <span>
      {prefix}{" "}
      <a
        href={mapLinkFor(stamp)}
        target="_blank"
        rel="noreferrer"
        title={`Accurate to about ${stamp.accuracyMeters} m`}
        className="text-primary underline-offset-2 hover:underline"
      >
        {locationLabel(stamp)}
      </a>
    </span>
  );
}
