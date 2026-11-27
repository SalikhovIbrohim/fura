import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import {
  addMember,
  changeMember,
  createInvite,
  errorTextKey,
  fetchInvites,
  fetchMembers,
  isApiError,
  revokeInvite,
  ROLES,
  type Invite,
  type Member,
  type Role,
} from "@/api";
import { Icon } from "@/components/icons";
import { alertVariants } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select } from "@/components/ui/select";
import { toast } from "@/components/ui/toast";
import type { TextKey } from "@/i18n";
import { useT } from "@/i18n-context";
import { formatDay, inviteLinkOf, shareUrl } from "@/invites";
import { cn } from "@/lib/utils";
import { useSession } from "@/session";
import { openTelegramLink } from "@/telegram";
import { parseTelegramId } from "@/telegram-id";

/**
 * The window that is open: none, a new invite, the link of an invite (just made, or one of the list whose link could
 * not be copied by itself), a new member by Telegram id, or the member being changed.
 */
type Editing = null | { kind: "invite" } | { kind: "link"; invite: Invite; fresh: boolean } | { kind: "add" } | { kind: "edit"; member: Member };

/** Copies text to the clipboard; false when the browser would not (the caller then shows the text to copy by hand). */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

/**
 * The admin's list of the people of the company: who signs in with which Telegram account and in which role. The
 * main button invites a person by a personal link (nobody types a Telegram id); the quieter one beside it adds a
 * person by the id. The pencil of a row changes the name, the role and the access. Under the people, the invites:
 * those still waiting, each with its link, and what became of the recent ones.
 */
export function People() {
  const t = useT();
  const { me, lost, refused, reloadMe } = useSession();
  // null: loading; a text key: did not load.
  const [members, setMembers] = useState<Member[] | TextKey | null>(null);
  const [invites, setInvites] = useState<Invite[] | TextKey | null>(null);
  const [editing, setEditing] = useState<Editing>(null);

  const loadInvites = useCallback(() => {
    setInvites(null);
    fetchInvites().then(setInvites, (error: unknown) => {
      // Signed out, or not an admin any more: the list of the people says so, and the screen goes with it.
      if (lost(error) || isApiError(error, "forbidden")) return;
      setInvites("people.invites.loadFailed");
    });
  }, [lost]);
  useEffect(loadInvites, [loadInvites]);

  const load = useCallback(() => {
    setMembers(null);
    fetchMembers().then(setMembers, (error: unknown) => {
      if (lost(error)) return;
      const shown = () => setMembers(errorTextKey(error) === "error.network" ? "people.loadFailed" : errorTextKey(error));
      // Not an admin any more: the person is read again, and with the new role this screen gives way to the home
      // screen. The error is shown only if the screen is still here after that (the role did not change).
      const reread = refused(error);
      if (reread) void reread.then(shown);
      else shown();
    });
  }, [lost, refused]);
  useEffect(load, [load]);

  function saved(member: Member, added: boolean) {
    setMembers((current) => {
      if (!Array.isArray(current)) return current;
      return added ? [...current, member] : current.map((item) => (item.userId === member.userId ? member : item));
    });
    setEditing(null);
    toast(added ? t("people.added", { name: member.name }) : t("people.saved"));
    // The admin changed their own name, role or access: the rest of the app has to know.
    if (member.userId === me.user.id) void reloadMe();
    // An admin who stopped being one has lost the invites they handed out: the list below has changed.
    if (!added) loadInvites();
  }

  function invited(invite: Invite) {
    setInvites((current) => (Array.isArray(current) ? [invite, ...current] : current));
    // The same window goes on to the link: handing it over is the other half of inviting.
    setEditing({ kind: "link", invite, fresh: true });
  }

  const shareText = (invite: Invite) => t("people.invite.shareText", { name: invite.name, app: me.company.appName });

  /** Copies the link of an invite of the list; when the browser will not, opens the window where it can be copied by hand. */
  async function copyLink(invite: Invite, link: string) {
    if (await copyText(link)) toast(t("people.invite.copied"));
    else setEditing({ kind: "link", invite, fresh: false });
  }

  const [revoking, setRevoking] = useState<number | null>(null);
  async function revoke(invite: Invite) {
    if (revoking !== null) return;
    setRevoking(invite.id);
    try {
      const revoked = await revokeInvite(invite.id);
      setInvites((current) => (Array.isArray(current) ? current.map((item) => (item.id === revoked.id ? revoked : item)) : current));
      toast(t("people.invites.revoked"));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      toast(t(errorTextKey(caught)), "error");
      // The person got in first: both lists have changed.
      if (isApiError(caught, "invite_used") || isApiError(caught, "not_found")) {
        loadInvites();
        load();
      }
    } finally {
      setRevoking(null);
    }
  }

  const pending = Array.isArray(invites) ? invites.filter((invite) => invite.status === "pending") : [];
  const recent = Array.isArray(invites) ? invites.filter((invite) => invite.status !== "pending") : [];

  return (
    <section className="mx-auto grid w-full max-w-[560px] gap-3.5" aria-label={t("section.people")}>
      <p className="text-muted-foreground">{t("people.lead")}</p>
      <div className="flex flex-wrap items-center gap-2.5">
        <Button type="button" onClick={() => setEditing({ kind: "invite" })}>
          <Icon name="plus" size={18} />
          {t("people.invite")}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setEditing({ kind: "add" })}>
          {t("people.addById")}
        </Button>
      </div>

      {members === null && (
        <p className="text-muted-foreground" role="status">
          {t("common.loading")}
        </p>
      )}
      {typeof members === "string" && (
        <>
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(members)}
          </p>
          <Button type="button" variant="outline" className="justify-self-start" onClick={load}>
            {t("common.retry")}
          </Button>
        </>
      )}
      {Array.isArray(members) && members.length === 0 && <p className="text-muted-foreground">{t("people.empty")}</p>}
      {Array.isArray(members) && members.length > 0 && (
        <ul className="glass-card divide-y divide-border overflow-hidden rounded-[26px]">
          {members.map((member) => (
            <li key={member.userId} className="flex items-center gap-3 px-4 py-3">
              <span className="grid min-w-0 flex-1 gap-1.5">
                <span className={cn("truncate font-semibold", !member.isActive && "text-muted-foreground")}>{member.name}</span>
                <span className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary">{t(`role.${member.role}`)}</Badge>
                  {!member.isActive && <Badge variant="destructive">{t("people.inactive")}</Badge>}
                  {member.userId === me.user.id && <Badge variant="outline">{t("people.you")}</Badge>}
                </span>
                <span className="truncate text-[13px] text-muted-foreground">ID {member.telegramId}</span>
              </span>
              <Button type="button" variant="outline" size="icon" aria-label={t("people.editOf", { name: member.name })} onClick={() => setEditing({ kind: "edit", member })}>
                <Icon name="edit" size={18} />
              </Button>
            </li>
          ))}
        </ul>
      )}

      <h2 className="mt-3 text-lg font-bold">{t("people.invites.title")}</h2>
      {invites === null && (
        <p className="text-muted-foreground" role="status">
          {t("common.loading")}
        </p>
      )}
      {typeof invites === "string" && (
        <>
          <p className={alertVariants({ variant: "destructive" })} role="alert">
            {t(invites)}
          </p>
          <Button type="button" variant="outline" className="justify-self-start" onClick={loadInvites}>
            {t("common.retry")}
          </Button>
        </>
      )}
      {Array.isArray(invites) && pending.length === 0 && <p className="text-muted-foreground">{t("people.invites.empty")}</p>}
      {pending.length > 0 && (
        <ul className="glass-card divide-y divide-border overflow-hidden rounded-[26px]">
          {pending.map((invite) => {
            const link = inviteLinkOf(invite);
            return (
              <li key={invite.id} className="grid gap-2.5 px-4 py-3">
                <span className="grid min-w-0 gap-1.5">
                  <span className="truncate font-semibold">{invite.name}</span>
                  <span className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                    <Badge variant="secondary">{t(`role.${invite.role}`)}</Badge>
                    <span className="text-[13px] text-muted-foreground">{t("people.invites.until", { date: formatDay(invite.expiresAt) })}</span>
                  </span>
                </span>
                <span className="flex flex-wrap gap-2">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={link === null}
                    aria-label={t("people.invites.copyOf", { name: invite.name })}
                    onClick={() => link !== null && void copyLink(invite, link)}
                  >
                    <Icon name="copy" size={17} />
                    {t("people.invites.copy")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={link === null}
                    aria-label={t("people.invites.sendOf", { name: invite.name })}
                    onClick={() => link !== null && openTelegramLink(shareUrl(link, shareText(invite)))}
                  >
                    <Icon name="send" size={17} />
                    {t("people.invites.send")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={revoking !== null}
                    aria-label={t("people.invites.revokeOf", { name: invite.name })}
                    onClick={() => void revoke(invite)}
                  >
                    <Icon name="x" size={17} />
                    {t("people.invites.revoke")}
                  </Button>
                </span>
              </li>
            );
          })}
        </ul>
      )}
      {recent.length > 0 && (
        <details className="group glass-card overflow-hidden rounded-[26px]">
          {/* A flex summary loses the browser's own marker: the arrow is drawn here and turns when the list opens. */}
          <summary className="flex min-h-12 cursor-pointer list-none items-center justify-between gap-3 px-4 font-semibold text-muted-foreground [&::-webkit-details-marker]:hidden">
            {t("people.invites.recent", { count: recent.length })}
            <Icon name="chevronRight" size={18} className="transition-transform group-open:rotate-90" />
          </summary>
          <ul className="divide-y divide-border border-t border-border">
            {recent.map((invite) => (
              <li key={invite.id} className="grid min-w-0 gap-1.5 px-4 py-3">
                <span className="truncate font-semibold text-muted-foreground">{invite.name}</span>
                <span className="flex flex-wrap items-center gap-1.5">
                  <Badge variant="secondary">{t(`role.${invite.role}`)}</Badge>
                  {invite.status !== "pending" && (
                    <Badge variant={invite.status === "used" ? "default" : "outline"}>{t(`people.invites.status.${invite.status}`)}</Badge>
                  )}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          {editing?.kind === "invite" && <InviteForm onCreated={invited} />}
          {editing?.kind === "link" && <InviteLink invite={editing.invite} fresh={editing.fresh} shareText={shareText(editing.invite)} />}
          {editing?.kind === "add" && <MemberForm onSaved={(member) => saved(member, true)} />}
          {editing?.kind === "edit" && <MemberForm member={editing.member} onSaved={(member) => saved(member, false)} />}
        </DialogContent>
      </Dialog>
    </section>
  );
}

/** The form of an invite: the name the person will have here, and the role, picked from the list. Nothing else is typed. */
function InviteForm({ onCreated }: { onCreated: (invite: Invite) => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [name, setName] = useState("");
  // Most of the people of a fleet are drivers.
  const [role, setRole] = useState<Role | "">("driver");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const cleanName = name.trim();
    if (cleanName === "") return setError("people.badName");
    if (role === "") return setError("error.bad_request");
    setBusy(true);
    setError(null);
    try {
      onCreated(await createInvite({ name: cleanName, role }));
    } catch (caught) {
      if (lost(caught)) return;
      await refused(caught);
      setError(errorTextKey(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <DialogTitle>{t("people.invite.title")}</DialogTitle>
      <DialogDescription>{t("people.invite.lead")}</DialogDescription>
      <Label>
        {t("people.field.name")}
        <Input name="name" autoComplete="off" enterKeyHint="done" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      <div className="grid gap-2 text-base font-semibold">
        <span aria-hidden="true">{t("people.field.role")}</span>
        <Select
          aria-label={t("people.field.role")}
          value={role}
          onChange={(next) => setRole(next as Role)}
          options={ROLES.map((item) => ({ value: item, label: t(`role.${item}`) }))}
        />
      </div>
      {error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(error)}
        </p>
      )}
      <Button type="submit" size="lg" disabled={busy}>
        {busy ? t("people.invite.creating") : t("people.invite.submit")}
      </Button>
    </form>
  );
}

/**
 * The link of an invite, to hand over: in a field that is only read, with two big buttons under it. One copies it,
 * the other opens Telegram's own "send to a chat" with the link and a line of words for the person.
 */
function InviteLink({ invite, fresh, shareText }: { invite: Invite; fresh: boolean; shareText: string }) {
  const t = useT();
  const field = useRef<HTMLInputElement>(null);
  const link = inviteLinkOf(invite);

  const select = () => {
    field.current?.focus();
    field.current?.select();
  };

  // Opened because the link could not be copied from the list: it stands selected, ready to be copied by hand.
  useEffect(() => {
    if (!fresh) select();
  }, [fresh]);

  async function copy(text: string) {
    if (await copyText(text)) {
      toast(t("people.invite.copied"));
      return;
    }
    select();
    toast(t("people.invite.copyFailed"), "warn");
  }

  return (
    <div className="grid gap-4">
      <DialogTitle>{fresh ? t("people.invite.ready.title") : t("people.invite.link")}</DialogTitle>
      <DialogDescription>{t("people.invite.ready.lead", { name: invite.name, date: formatDay(invite.expiresAt) })}</DialogDescription>
      {link === null ? (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t("people.invite.noLink")}
        </p>
      ) : (
        <>
          <Label>
            {t("people.invite.link")}
            <Input ref={field} name="inviteLink" readOnly value={link} onFocus={(event) => event.currentTarget.select()} />
          </Label>
          <Button type="button" size="lg" onClick={() => void copy(link)}>
            <Icon name="copy" size={19} />
            {t("people.invite.copy")}
          </Button>
          <Button type="button" variant="outline" size="lg" onClick={() => openTelegramLink(shareUrl(link, shareText))}>
            <Icon name="send" size={19} />
            {t("people.invite.send")}
          </Button>
        </>
      )}
    </div>
  );
}

/** The form of the window: every field for a new person; the name, the role and the access for one who is there. */
function MemberForm({ member, onSaved }: { member?: Member; onSaved: (member: Member) => void }) {
  const t = useT();
  const { lost, refused } = useSession();
  const [telegramId, setTelegramId] = useState("");
  const [name, setName] = useState(member?.name ?? "");
  const [role, setRole] = useState<Role | "">(member?.role ?? "");
  const [isActive, setIsActive] = useState(member?.isActive ?? true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<TextKey | null>(null);

  async function submit(event: FormEvent) {
    event.preventDefault();
    if (busy) return;
    const cleanName = name.trim();
    const id = member ? member.telegramId : parseTelegramId(telegramId);
    if (id === null) return setError("people.badTelegramId");
    if (cleanName === "") return setError("people.badName");
    if (role === "") return setError("error.bad_request");
    setBusy(true);
    setError(null);
    try {
      if (!member) {
        onSaved(await addMember({ telegramId: id, name: cleanName, role }));
        return;
      }
      // Only what was changed is sent.
      const change: Parameters<typeof changeMember>[1] = {};
      if (cleanName !== member.name) change.name = cleanName;
      if (role !== member.role) change.role = role;
      if (isActive !== member.isActive) change.isActive = isActive;
      onSaved(Object.keys(change).length === 0 ? member : await changeMember(member.userId, change));
    } catch (caught) {
      if (lost(caught)) return;
      // Demoted while the window was open: the person is read again and the whole screen goes with the role.
      await refused(caught);
      setError(errorTextKey(caught));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="grid gap-4" onSubmit={submit} noValidate>
      <DialogTitle>{member ? t("people.edit.title") : t("people.add.title")}</DialogTitle>
      <DialogDescription>{member ? `${member.name} · ID ${member.telegramId}` : t("people.add.lead")}</DialogDescription>
      {!member && (
        <Label>
          {t("people.field.telegramId")}
          <Input
            name="telegramId"
            inputMode="numeric"
            autoComplete="off"
            enterKeyHint="next"
            required
            value={telegramId}
            onChange={(event) => setTelegramId(event.target.value)}
          />
        </Label>
      )}
      <Label>
        {t("people.field.name")}
        <Input name="name" autoComplete="off" maxLength={100} required value={name} onChange={(event) => setName(event.target.value)} />
      </Label>
      {/* Not a <label>: the list is a button, and a press on the words would open it. The list has the name itself. */}
      <div className="grid gap-2 text-base font-semibold">
        <span aria-hidden="true">{t("people.field.role")}</span>
        <Select
          aria-label={t("people.field.role")}
          value={role}
          onChange={(next) => setRole(next as Role)}
          options={ROLES.map((item) => ({ value: item, label: t(`role.${item}`) }))}
        />
      </div>
      {member && (
        <div className="grid gap-1">
          <label className="flex min-h-11 cursor-pointer items-center gap-3 text-base font-semibold">
            <Checkbox checked={isActive} onChange={(event) => setIsActive(event.target.checked)} />
            {t("people.field.active")}
          </label>
          <p className="text-sm text-muted-foreground">{t("people.field.activeHint")}</p>
        </div>
      )}
      {error && (
        <p className={alertVariants({ variant: "destructive" })} role="alert">
          {t(error)}
        </p>
      )}
      <Button type="submit" size="lg" disabled={busy}>
        {busy ? t("common.saving") : member ? t("common.save") : t("people.add.submit")}
      </Button>
    </form>
  );
}
