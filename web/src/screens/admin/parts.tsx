import { createContext, useContext, type ReactNode } from "react";
import { useTelegramBackButton } from "@/telegram";
import { PageHead } from "../owner/parts";

/**
 * The pages of the admin open from the settings, and some are sections of the menu of a computer, too, where the frame
 * names them and no way back is needed: a page draws its head only when it was opened from the settings.
 */
const PageContext = createContext<{ title: string; onBack: () => void } | null>(null);
export const AdminPageProvider = PageContext.Provider;

export function AdminHead({ title, end }: { title?: string; end?: ReactNode }) {
  const page = useContext(PageContext);
  return page === null ? null : <Head title={title ?? page.title} end={end} onBack={page.onBack} />;
}

/** The head of a page one step deeper: a person, a group of categories. It is drawn wherever the page is. */
export function Head({ title, end, onBack }: { title: string; end?: ReactNode; onBack: () => void }) {
  useTelegramBackButton(onBack);
  return <PageHead title={title} end={end} onBack={onBack} />;
}

/** A number or a word that is not the matter of the row. */
export const Quiet = ({ children }: { children: ReactNode }) => <span className="font-normal text-muted-foreground tabular-nums">{children}</span>;
