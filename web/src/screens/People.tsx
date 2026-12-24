import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  ApiError,
  changeMember,
  createInvite,
  driversApi,
  errorTextKey,
  fetchDriverWallets,
  fetchInvites,
  fetchMembers,
  isApiError,
  makeDriverLink,
  revokeInvite,
  ROLES,
  type Driver,
  type DriverWallets,
  type Invite,
  type Member,
  type Role,
} from "@/api";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { formatDay, inviteLinkOf, shareUrl } from "@/invites";
import { centsToDollars, dollarsToCents } from "@/money";
import { wholeDollars } from "@/driver";
import { cleanPhone, sameName } from "@/reference";
import { useSession } from "@/session";
import { openTelegramLink } from "@/telegram";
import { phoneText } from "@/trips";
import { AdminHead, Head } from "./admin/parts";
import { Choice, Fact, Facts, FormPage, Pill, useAsk, Window } from "./driver/parts";
import { CallRow, column, Dock, FoldedRows, Row, Rows, SectionTitle } from "./owner/parts";
import { askTwin } from "./reference/ListScreen";
import { PhoneField } from "./reference/Lists";
import { LoadState, useLoaded } from "./reference/parts";

type Everyone = { drivers: Driver[]; members: Member[]; invites: Invite[]; wallets: DriverWallets["drivers"] };
const readEveryone = async (): Promise<Everyone> => {
  const [drivers, members, invites, wallets] = await Promise.all([driversApi.fetch(), fetchMembers(), fetchInvites(), fetchDriverWallets()]);
  return { drivers, members, invites, wallets: wallets.drivers };
};

const STAFF_ROLES = ["office", "owner", "admin"] as const satisfies readonly Role[];

/** What is open over the list: a page of a person, or a window. */
type Page = null | { driver: number } | { member: number } | { invite: number };
type Open = null | { kind: "who" } | { kind: "driver"; driver?: Driver } | { kind: "staff" } | { kind: "member"; member: Member } | { kind: "link"; invite: Invite } | { kind: "newPhone"; driver: Driver };

/**
 * The people of the company: the drivers by their cards, everybody else by the account they sign in with. One line
 * each, and only what is not in order beside a name. A press opens the page of the person.
 */
export function People() {
  const t = useT();
  const { me, lost, refused, reloadMe } = useSession();
  const [everyone, , reload] = useLoaded(readEveryone);
  const [kept, setKept] = useState<Everyone | null>(null);
  const [page, setPage] = useState<Page>(null);
  const [open, setOpen] = useState<Open>(null);
  const [busy, setBusy] = useState(false);
  // While the list is read again the one there was stays on the screen.
  useEffect(() => {
    if (typeof everyone === "object" && everyone !== null) setKept(everyone);
  }, [everyone]);
  const all = typeof everyone === "object" && everyone !== null ? everyone : kept;

  const loginOf = (driver: Driver) => (driver.userId === null ? undefined : all?.members.find((member) => member.userId === driver.userId));
  const linkOf = (driver: Driver) => all?.invites.find((invite) => invite.driverId === driver.id && invite.status === "pending");
  const signsIn = (driver: Driver) => loginOf(driver)?.isActive === true;

  const close = () => setOpen(null);
  function done(said?: string) {
    close();
    if (said !== undefined) toast(said);
    reload();
  }

  /** A step that needs no form: one at a time, a refusal in words. */
  async function act(work: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    try {
      await work();
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
      if (isApiError(caught, "invite_used") || isApiError(caught, "not_found")) reload();
    } finally {
      setBusy(false);
    }
  }
  const giveLink = (driver: Driver) =>
    act(async () => {
      const invite = await makeDriverLink(driver.id);
      setOpen({ kind: "link", invite });
      reload();
    });
  const switchDriver = (driver: Driver) => act(async () => (await driversApi.change(driver.id, { isActive: !driver.isActive }), done(t("reference.saved"))));
  const switchMember = (member: Member) =>
    act(async () => {
      await changeMember(member.userId, { isActive: !member.isActive });
      done(t("reference.saved"));
      if (member.userId === me.user.id) void reloadMe();
    });
  const revoke = (invite: Invite) =>
    act(async () => {
      await revokeInvite(invite.id);
      setPage(null);
      done(t("people.invites.revoked"));
    });

  const windows = (
    <>
      <Window open={open?.kind === "who" || open?.kind === "link" || open?.kind === "newPhone"} onClose={close}>
        {open?.kind === "who" && (
          <div className="grid gap-4">
            <DialogTitle>{t("adm.who")}</DialogTitle>
            <DialogDescription className="sr-only">{t("adm.who")}</DialogDescription>
            <Rows>
              <Row data-add="driver" title={t("role.driver")} onClick={() => setOpen({ kind: "driver" })} />
              <Row data-add="staff" title={t("adm.staffOne")} onClick={() => setOpen({ kind: "staff" })} />
            </Rows>
          </div>
        )}
        {open?.kind === "link" && <InviteLink invite={open.invite} shareText={t("people.invite.shareText", { name: open.invite.name, app: me.company.appName })} />}
        {open?.kind === "newPhone" && (
          <div className="grid gap-4">
            <DialogTitle>{t("adm.newPhone")}</DialogTitle>
            <DialogDescription>{t("adm.newPhone.text")}</DialogDescription>
            <div className="grid grid-cols-[1fr_2fr] gap-2.5">
              <Button type="button" variant="outline" size="lg" className="px-2" onClick={close}>
                {t("common.cancel")}
              </Button>
              <Button type="button" size="lg" className="px-3" disabled={busy} onClick={() => void giveLink(open.driver)} data-action="newLink">
                {t("adm.newLink")}
              </Button>
            </div>
          </div>
        )}
      </Window>
      <Window page open={open?.kind === "driver" || open?.kind === "staff" || open?.kind === "member"} onClose={close}>
        {open?.kind === "driver" && (
          <DriverForm
            item={open.driver}
            items={all?.drivers ?? []}
            onClose={close}
            onSaved={(driver) => {
              if (open.driver) return done(t("reference.saved"));
              // Adding a driver and sending him his link is one matter.
              setPage({ driver: driver.id });
              toast(t("reference.added", { name: driver.name }));
              void giveLink(driver);
            }}
          />
        )}
        {open?.kind === "staff" && (
          <StaffForm
            taken={[...(all?.members ?? []).filter((member) => member.role !== "driver" && member.isActive).map((member) => member.name), ...(all?.invites ?? []).filter((invite) => invite.status === "pending").map((invite) => invite.name)]}
            onClose={close}
            onSaved={(invite) => {
              setOpen({ kind: "link", invite });
              reload();
            }}
          />
        )}
        {open?.kind === "member" && (
          <MemberForm
            member={open.member}
            onClose={close}
            onSaved={() => {
              done(t("reference.saved"));
              // The admin changed their own name or role: the rest of the app has to know.
              if (open.member.userId === me.user.id) void reloadMe();
            }}
          />
        )}
      </Window>
    </>
  );

  const buttons = (first: ReactNode, second: ReactNode) => (
    <div className="grid grid-cols-2 gap-2.5">
      {first}
      {second}
    </div>
  );
  const quiet = (label: string, onClick: () => void, action: string) => (
    <Button type="button" variant="outline" size="lg" className="px-2" disabled={busy} onClick={onClick} data-action={action}>
      {label}
    </Button>
  );

  if (all !== null && page !== null) {
    const back = () => setPage(null);
    const driver = "driver" in page ? all.drivers.find((item) => item.id === page.driver) : undefined;
    const member = "member" in page ? all.members.find((item) => item.userId === page.member) : undefined;
    const invite = "invite" in page ? all.invites.find((item) => item.id === page.invite) : undefined;
    if (driver)
      return (
        <DriverPage driver={driver} member={loginOf(driver)} link={linkOf(driver)} wallet={all.wallets.find((item) => item.driver.id === driver.id)} busy={busy} onBack={back} onLink={() => (signsIn(driver) ? setOpen({ kind: "newPhone", driver }) : void giveLink(driver))}>
          {buttons(quiet(t(driver.isActive ? "adm.switchOff" : "adm.switchOn"), () => void switchDriver(driver), "switch"), quiet(t("adm.edit"), () => setOpen({ kind: "driver", driver }), "edit"))}
          {windows}
        </DriverPage>
      );
    if (member)
      return (
        <div className={column} data-page="member">
          <Head title={member.name} end={member.isActive ? undefined : <Pill tone="plain">{t("adm.off")}</Pill>} onBack={back} />
          <Facts>
            <Fact name={t("people.field.role")}>{t(`role.${member.role}`)}</Fact>
            <Fact name="Telegram">{t(member.isActive ? "adm.signedIn" : "adm.off")}</Fact>
          </Facts>
          {buttons(quiet(t(member.isActive ? "adm.switchOff" : "adm.switchOn"), () => void switchMember(member), "switch"), quiet(t("adm.edit"), () => setOpen({ kind: "member", member }), "edit"))}
          {windows}
        </div>
      );
    if (invite)
      return (
        <div className={column} data-page="invite">
          <Head title={invite.name} onBack={back} />
          <Facts>
            <Fact name={t("people.field.role")}>{t(`role.${invite.role}`)}</Fact>
            <Fact name="Telegram">
              <span className="text-warning">{t("adm.linkSent", { day: formatDay(invite.createdAt).slice(0, 5) })}</span>
            </Fact>
          </Facts>
          <Rows>
            <Row data-action="link" title={t("adm.link")} onClick={() => setOpen({ kind: "link", invite })} />
          </Rows>
          {quiet(t("people.invites.revoke"), () => void revoke(invite), "revoke")}
          {windows}
        </div>
      );
  }

  const cards = [...(all?.drivers ?? [])].sort((a, b) => Number(b.isActive) - Number(a.isActive));
  const linked = new Set(cards.map((driver) => driver.userId));
  // Everybody who is not a driver by a card. A driver's account without a card is here, too: nobody is lost from sight.
  const staff = (all?.members ?? []).filter((member) => !linked.has(member.userId) && (member.role !== "driver" || member.isActive));
  const waiting = (all?.invites ?? []).filter((invite) => invite.status === "pending" && invite.driverId === null);
  const memberRow = (member: Member) => (
    <Row key={member.userId} data-member={member.userId} title={member.name} aside={t(member.userId === me.user.id ? "people.you" : `role.${member.role}`)} end={member.isActive ? undefined : <Pill tone="plain">{t("adm.off")}</Pill>} onClick={() => setPage({ member: member.userId })} />
  );
  const cardRow = (driver: Driver) => (
    <Row key={driver.id} data-driver={driver.id} title={driver.name} end={!driver.isActive ? <Pill tone="plain">{t("adm.off")}</Pill> : signsIn(driver) ? undefined : <Pill>{t("adm.notIn")}</Pill>} onClick={() => setPage({ driver: driver.id })} />
  );
  const gone = [...cards.filter((driver) => !driver.isActive).map(cardRow), ...staff.filter((member) => !member.isActive).map(memberRow)];

  return (
    <div className={column}>
      <AdminHead />
      {all === null && <LoadState value={everyone} onRetry={reload} />}
      {all !== null && (
        <>
          {cards.some((driver) => driver.isActive) && (
            <>
              <SectionTitle>{t("adm.drivers")}</SectionTitle>
              <Rows label={t("adm.drivers")}>{cards.filter((driver) => driver.isActive).map(cardRow)}</Rows>
            </>
          )}
          <SectionTitle>{t("adm.staff")}</SectionTitle>
          <Rows label={t("adm.staff")}>
            {staff.filter((member) => member.isActive).map(memberRow)}
            {waiting.map((invite) => (
              <Row key={`invite-${invite.id}`} data-invite={invite.id} title={invite.name} aside={t(`role.${invite.role}`)} end={<Pill>{t("adm.notIn")}</Pill>} onClick={() => setPage({ invite: invite.id })} />
            ))}
          </Rows>
          <FoldedRows folded={t("adm.gone", { count: gone.length })} title={t("adm.goneTitle")} rows={gone} />
        </>
      )}
      <Dock label={t("reference.add.submit")} disabled={all === null} onClick={() => setOpen({ kind: "who" })} data-action="add" />
      {windows}
    </div>
  );
}

type DriverPageProps = { driver: Driver; member: Member | undefined; link: Invite | undefined; wallet: DriverWallets["drivers"][number] | undefined; busy: boolean; onBack: () => void; onLink: () => void; children: ReactNode };

/** The page of a driver: whether he signs in, where he is now, his money, his link. */
function DriverPage({ driver, member, link, wallet, busy, onBack, onLink, children }: DriverPageProps) {
  const t = useT();
  const { openTarget } = useSession();
  const inside = member?.isActive === true;
  const telegram = !driver.isActive ? "adm.off" : inside ? "adm.signedIn" : link ? null : "adm.notIn.long";
  return (
    <div className={column} data-page="driver">
      <Head title={driver.name} end={driver.isActive ? undefined : <Pill tone="plain">{t("adm.off")}</Pill>} onBack={onBack} />
      <Facts>
        <Fact name={t("reference.field.phone")}>{driver.phone === null ? "—" : phoneText(driver.phone)}</Fact>
        <Fact name="Telegram">
          <span className={driver.isActive && !inside ? "text-warning" : undefined}>{telegram === null ? t("adm.linkSent", { day: formatDay(link!.createdAt).slice(0, 5) }) : t(telegram)}</span>
        </Fact>
        <Fact name={t("adm.now")}>{wallet?.driver.trip ? t("adm.onTrip", { number: wallet.driver.trip.number }) : t("adm.noTrip")}</Fact>
      </Facts>
      {driver.phone !== null && <CallRow phone={driver.phone} />}
      <Rows>
        <Row data-action="wallet" title={t("adm.wallet")} end={wallet && wholeDollars(wallet.wallet.netUsdMinor)} onClick={() => openTarget({ kind: "driver", id: driver.id })} />
        {driver.isActive && <Row data-action="link" title={t(inside ? "adm.newPhone" : "adm.link")} onClick={busy ? undefined : onLink} />}
      </Rows>
      {children}
    </div>
  );
}

function NameField({ value, onChange }: { value: string; onChange: (value: string) => void }) {
  const t = useT();
  return (
    <Label>
      {t("adm.fullName")}
      <Input name="name" autoComplete="off" enterKeyHint="next" maxLength={100} required value={value} onChange={(event) => onChange(event.target.value)} />
    </Label>
  );
}

function DriverForm({ item, items, onSaved, onClose }: { item?: Driver; items: readonly Driver[]; onSaved: (driver: Driver) => void; onClose: () => void }) {
  const t = useT();
  const [name, setName] = useState(item?.name ?? "");
  const [phone, setPhone] = useState(item?.phone ?? "");
  const [salary, setSalary] = useState(item && item.defaultSalaryMinor > 0 ? centsToDollars(item.defaultSalaryMinor) : "");
  const form = useAsk([name, phone, salary].join("|"), { twin: t("adm.twin"), noPhone: t("adm.noPhone") });

  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      const input = { name: name.trim(), phone: cleanPhone(phone), defaultSalaryMinor: salary.trim() === "" ? 0 : dollarsToCents(salary) };
      if (input.name === "") return "people.badName";
      if (input.phone === false) return "reference.badPhone";
      if (input.defaultSalaryMinor === null) return "reference.drivers.badSalary";
      const values = { ...input, phone: input.phone, defaultSalaryMinor: input.defaultSalaryMinor };
      return (async () => {
        askTwin(items, (driver) => driver.name, values.name, item?.id, checked);
        if (!checked && values.phone === null) throw new ApiError("check", 409, ["noPhone"]);
        onSaved(item ? await driversApi.change(item.id, values) : await driversApi.add(values));
      })();
    });
  return (
    <FormPage plain title={t(item ? "reference.drivers.edit" : "reference.drivers.new")} submitLabel={t(item ? "common.save" : "reference.add.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      <NameField value={name} onChange={setName} />
      <PhoneField value={phone} onChange={setPhone} />
      <Label>
        {t("reference.drivers.salary")}
        <Input name="salary" inputMode="decimal" autoComplete="off" enterKeyHint="done" placeholder="0" maxLength={16} value={salary} onChange={(event) => setSalary(event.target.value)} />
      </Label>
    </FormPage>
  );
}

/** Somebody who is not a driver: the name and the role are written, and the link is ready. */
function StaffForm({ taken, onSaved, onClose }: { taken: readonly string[]; onSaved: (invite: Invite) => void; onClose: () => void }) {
  const t = useT();
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("office");
  const form = useAsk([name, role].join("|"), { twin: t("adm.twin") });
  const submit = (event: FormEvent) =>
    form.submit(event, (checked): TextKey | Promise<void> => {
      if (name.trim() === "") return "people.badName";
      return (async () => {
        if (!checked && taken.some((other) => sameName(other, name))) throw new ApiError("check", 409, ["twin"]);
        onSaved(await createInvite({ name: name.trim(), role }));
      })();
    });
  return (
    <FormPage plain title={t("adm.staffNew")} submitLabel={t("reference.add.submit")} ask={form} onSubmit={submit} onClose={onClose}>
      <NameField value={name} onChange={setName} />
      <Choice label={t("people.field.role")} value={role} options={STAFF_ROLES.map((item) => ({ value: item as Role, label: t(`role.${item}`) }))} onChange={setRole} />
    </FormPage>
  );
}

function MemberForm({ member, onSaved, onClose }: { member: Member; onSaved: () => void; onClose: () => void }) {
  const t = useT();
  const [name, setName] = useState(member.name);
  const [role, setRole] = useState<Role>(member.role);
  const form = useAsk([name, role].join("|"), {});
  const submit = (event: FormEvent) =>
    form.submit(event, (): TextKey | Promise<void> => {
      if (name.trim() === "") return "people.badName";
      const change = { ...(name.trim() !== member.name && { name: name.trim() }), ...(role !== member.role && { role }) };
      return Object.keys(change).length === 0 ? Promise.resolve(onSaved()) : changeMember(member.userId, change).then(onSaved);
    });
  return (
    <FormPage plain title={t("adm.edit")} submitLabel={t("common.save")} ask={form} onSubmit={submit} onClose={onClose}>
      <NameField value={name} onChange={setName} />
      <Choice label={t("people.field.role")} value={role} options={(member.role === "driver" ? ROLES : STAFF_ROLES).map((item) => ({ value: item as Role, label: t(`role.${item}`) }))} onChange={setRole} columns={2} />
    </FormPage>
  );
}

/** The link of an invite, to hand over: sent to a chat of Telegram, or copied. */
function InviteLink({ invite, shareText }: { invite: Invite; shareText: string }) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  const link = inviteLinkOf(invite);
  const copy = useCallback(
    async (text: string) => {
      try {
        await navigator.clipboard.writeText(text);
        toast(t("people.invite.copied"));
      } catch {
        // The browser would not: the link stands selected, ready to be copied by hand.
        field.current?.focus();
        field.current?.select();
        toast(t("people.invite.copyFailed"), "warn");
      }
    },
    [t],
  );
  return (
    <div className="grid gap-4" data-link>
      <DialogTitle>{t("adm.linkFor", { name: invite.name })}</DialogTitle>
      <DialogDescription className="tabular-nums">{t("adm.linkUntil", { date: formatDay(invite.expiresAt) })}</DialogDescription>
      {link === null ? (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t("people.invite.noLink")}
        </p>
      ) : (
        <>
          <Input ref={field} name="inviteLink" aria-label={t("people.invite.link")} readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
          <Button type="button" size="lg" onClick={() => openTelegramLink(shareUrl(link, shareText))}>
            <Icon name="send" size={19} />
            {t("people.invite.send")}
          </Button>
          <Button type="button" variant="outline" size="lg" onClick={() => void copy(link)}>
            <Icon name="copy" size={19} />
            {t("people.invite.copy")}
          </Button>
        </>
      )}
    </div>
  );
}
