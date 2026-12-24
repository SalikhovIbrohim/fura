import { useState, type FormEvent } from "react";
import { COUNTRIES, pointsApi, type Country, type Point, type PointInput } from "@/api";
import { Icon } from "@/components/icons";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { findPlace } from "@/place";
import { changesOf, coordinates } from "@/reference";
import { COUNTRY_NAME } from "../driver/parts";
import { Detail, ListScreen, type RowFormProps } from "./ListScreen";
import { Field, FormFrame, useSubmit } from "./parts";

/**
 * The points of the road (docs/spec.md, section 21): a name on the map with a radius. A driver's mark falls in the
 * nearest one; a base is where a trip ends. The place is pasted from any map, or taken from the phone in his hand.
 */
export function Points() {
  const t = useT();
  return (
    <ListScreen<Point, PointInput>
      api={pointsApi}
      lead="reference.points.lead"
      addLabel="reference.points.add"
      title={(point) => point.name}
      details={(point) => (
        <>
          {point.isBase && <Badge variant="secondary">{t("reference.points.base")}</Badge>}
          <Detail>{`${t(COUNTRY_NAME[point.country])}, ${t("trips.km", { value: point.radiusKm })}`}</Detail>
        </>
      )}
      Form={PointForm}
    />
  );
}

function PointForm({ item, onSaved }: RowFormProps<Point>) {
  const t = useT();
  const state = useSubmit();
  const [name, setName] = useState(item?.name ?? "");
  const [country, setCountry] = useState<Country>(item?.country ?? "kz");
  const [place, setPlace] = useState(item ? `${item.lat.toFixed(5)}, ${item.lng.toFixed(5)}` : "");
  const [radius, setRadius] = useState(String(item?.radiusKm ?? 10));
  const [isBase, setIsBase] = useState(item?.isBase ?? false);
  const [finding, setFinding] = useState(false);

  async function here() {
    setFinding(true);
    const found = await findPlace();
    setFinding(false);
    if (typeof found === "string") toast(t(found === "denied" ? "drv.place.denied" : "drv.place.unavailable"), "warn");
    else setPlace(`${found.lat.toFixed(5)}, ${found.lng.toFixed(5)}`);
  }

  const submit = (event: FormEvent) =>
    state.submit(event, (): TextKey | Promise<void> => {
      const at = coordinates(place);
      if (name.trim() === "") return "reference.badName";
      if (at === null) return "reference.points.badPlace";
      if (!/^\d{1,3}$/.test(radius.trim()) || Number(radius) < 1 || Number(radius) > 200) return "reference.points.badRadius";
      const input: PointInput = { name: name.trim(), country, ...at, radiusKm: Number(radius), isBase };
      return (async () => {
        if (!item) return onSaved(await pointsApi.add(input));
        const { id: _id, isActive: _isActive, ...before } = item;
        const change = changesOf<PointInput>(before, input);
        onSaved(change === null ? item : await pointsApi.change(item.id, change));
      })();
    });

  return (
    <FormFrame title={t(item ? "reference.points.edit" : "reference.points.new")} submitLabel={t(item ? "common.save" : "reference.add.submit")} state={state} onSubmit={submit}>
      <Label>
        {t("reference.field.title")}
        <Input name="name" autoComplete="off" enterKeyHint="next" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      <Field label={t("drv.country")}>
        <Select aria-label={t("drv.country")} value={country} onChange={(next) => setCountry(next as Country)} options={COUNTRIES.map((code) => ({ value: code, label: t(COUNTRY_NAME[code]) }))} />
      </Field>
      <Label>
        {t("reference.points.place")}
        <Input name="place" autoComplete="off" placeholder="41.31100, 69.27900" maxLength={60} required value={place} onChange={(event) => setPlace(event.target.value)} />
      </Label>
      <Button type="button" variant="outline" className="justify-self-start" disabled={finding} onClick={() => void here()}>
        <Icon name="pin" size={18} />
        {t(finding ? "drv.place.finding" : "reference.points.here")}
      </Button>
      <Label>
        {t("reference.points.radius")}
        <Input name="radiusKm" inputMode="numeric" autoComplete="off" maxLength={3} required value={radius} onChange={(event) => setRadius(event.target.value)} />
      </Label>
      <label className="flex min-h-11 cursor-pointer items-center gap-3 text-base">
        <Checkbox name="isBase" checked={isBase} onChange={(event) => setIsBase(event.target.checked)} />
        {t("reference.points.isBase")}
      </label>
    </FormFrame>
  );
}
