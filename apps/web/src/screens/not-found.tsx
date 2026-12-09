import { Link } from "@tanstack/react-router";
import { useI18n } from "../i18n/i18n.tsx";
import { Page } from "../app/shell.tsx";
import { EmptyState } from "../components/common.tsx";

export function NotFound() {
  const { t } = useI18n();
  return (
    <Page>
      <EmptyState
        title={t("notFound.title")}
        body={t("notFound.body")}
        action={
          <Link to="/" className="mt-2 text-base text-accent-text hover:underline">
            {t("nav.today")}
          </Link>
        }
      />
    </Page>
  );
}
