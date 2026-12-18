import { Section } from '../components/ui';

/** The crew app (status buttons + GPS) is part of ambulance dispatch, which is built next. */
export function Crew({ username }: { username: string }) {
  return (
    <div className="mx-auto max-w-md">
      <Section title={`Unit · ${username}`}>
        <p className="text-[15px]">No transfer assigned.</p>
        <p className="mt-2 text-[13px] text-ink-3">
          When the control room dispatches this unit, the patient, pickup and destination appear here with
          <b className="text-ink-2"> Picked up</b>, <b className="text-ink-2">In transit</b> and <b className="text-ink-2">Arrived</b> buttons.
          Ambulance dispatch is not built yet.
        </p>
      </Section>
    </div>
  );
}
