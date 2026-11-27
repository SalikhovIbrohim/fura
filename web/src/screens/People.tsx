import { useCallback, useEffect, useState, type FormEvent } from "react";
import { addMember, changeMember, errorTextKey, fetchMembers, ROLES, type Member, type Role } from "@/api";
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
import { cn } from "@/lib/utils";
import { useSession } from "@/session";
import { parseTelegramId } from "@/telegram-id";

/** The window that is open: none, a new member, or the member being changed. */
type Editing = null | { kind: "add" } | { kind: "edit"; member: Member };

/**
 * The admin's list of the people of the company: who signs in with which Telegram account and in which role. The
 * button above the list adds a person, the pencil of a row changes the name, the role and the access.
 */
export function People() {
  const t = useT();
  const { me, lost, refused, reloadMe } = useSession();
  // null: loading; a text key: did not load.
  const [members, setMembers] = useState<Member[] | TextKey | null>(null);
  const [editing, setEditing] = useState<Editing>(null);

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
  }

  return (
    <section className="mx-auto grid w-full max-w-[560px] gap-3.5" aria-label={t("section.people")}>
      <p className="text-muted-foreground">{t("people.lead")}</p>
      <Button type="button" className="justify-self-start" onClick={() => setEditing({ kind: "add" })}>
        <Icon name="plus" size={18} />
        {t("people.add")}
      </Button>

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

      <Dialog open={editing !== null} onOpenChange={(open) => !open && setEditing(null)}>
        <DialogContent>
          {editing?.kind === "add" && <MemberForm onSaved={(member) => saved(member, true)} />}
          {editing?.kind === "edit" && <MemberForm member={editing.member} onSaved={(member) => saved(member, false)} />}
        </DialogContent>
      </Dialog>
    </section>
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
