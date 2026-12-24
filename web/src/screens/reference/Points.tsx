import { useState, type FormEvent } from "react";
import { ApiError, COUNTRIES, pointsApi, type Country, type Point, type PointInput } from "@/api";
import { Icon } from "@/components/icons";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { findPlace } from "@/place";
import { coordinates, kmBetween } from "@/reference";
import { Choice, COUNTRY_SHORT, FormPage, useAsk } from "../driver/parts";
import { askTwin, InUse, ListScreen, saveRow, type RowFormProps } from "./ListScreen";
import { Field } from "./parts";

/**
 * The points of the road (docs/spec.md, section 21): a name on the map with a radius. A driver's mark falls in the
 * nearest one; a base is where a trip ends. The place is pasted from any map, or taken from the phone in his hand.
 */
export function Points() {
  const t = useT();
  return (
    <ListScreen<Point, PointInput>
      api={pointsApi}
      addLabel="reference.points.add"
      title={(point) => point.name}
      aside={(point) => (point.isBase ? t("reference.points.base") : undefined)}
      end={(point) => <span className="font-normal text-muted-foreground">{t("trips.km", { value: point.radiusKm })}</span>}
      Form={PointForm}
    />
  );
}

function PointForm({ item, items, onSaved, onClose }: RowFormProps<Point>) {
  const t = useT();
  const [isActive, setIsActive] = useState(item?.isActive ?? true);
  const [name, setName] = useState(item?.name ?? "");
  const [country, setCountry] = useState<Country>(item?.country ?? "uz");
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

  const at = coordinates(place);
  const moved = item !== undefined && at !== null ? kmBetween(item, at) : 0;
  const near = at === null || !isActive ? undefined : items.find((point) => point.id !== item?.id && point.isActive && kmBetween(point, at) < Math.max(1, Math.min(point.radiusKm, Number(radius) || 1) / 2));
  const form = useAsk([name, country, place, radius, isBase, isActive].join("|"), { twin: t("adm.twin"), moved: t("adm.point.moved", { km: Math.round(moved) }), near: t("adm.point.near", { name: near?.name ?? "" }) });
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (name.trim() === "") return "reference.badName";
      if (at === null) return "reference.points.badPlace";
      if (!/^\d{1,3}$/.test(radius.trim()) || Number(radius) < 1 || Number(radius) > 200) return "reference.points.badRadius";
      const input: PointInput = { name: name.trim(), country, ...at, radiusKm: Number(radius), isBase };
      const before = item && { name: item.name, country: item.country, lat: item.lat, lng: item.lng, radiusKm: item.radiusKm, isBase: item.isBase };
      return (async () => {
        if (!checked && moved > 1) throw new ApiError("check", 409, ["moved"]);
        if (!checked && near !== undefined && (item === undefined || moved > 1)) throw new ApiError("check", 409, ["near"]);
        askTwin(items, (point) => point.name, name, item?.id, checked);
        await saveRow(pointsApi, item, before, input, isActive, onSaved);
      })();
    });

  return (
    <FormPage plain title={t(item ? "reference.points.edit" : "reference.points.new")} submitLabel={t(item ? "common.save" : "reference.add.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      <Label>
        {t("reference.field.title")}
        <Input name="name" autoComplete="off" enterKeyHint="next" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      <Choice label={t("drv.country")} value={country} options={COUNTRIES.map((code) => ({ value: code, label: t(COUNTRY_SHORT[code]) }))} onChange={setCountry} />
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
      <Field label={t("adm.point.base")}>
        <Choice
          label={t("adm.point.base")}
          value={isBase ? "yes" : "no"}
          options={[
            { value: "no", label: t("common.no") },
            { value: "yes", label: t("adm.point.base.yes") },
          ]}
          onChange={(next) => setIsBase(next === "yes")}
        />
      </Field>
      {item && <InUse value={isActive} onChange={setIsActive} />}
    </FormPage>
  );
}
