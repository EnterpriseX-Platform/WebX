import type { Locale } from "@/lib/i18n";

// What the home route shows when the CMS lists no workspace yet (a fresh install): a plain page, so the build still
// has a home page. Once a workspace exists the build draws that workspace's home instead.
export default function NotSetUp({ locale }: { locale: Locale }) {
  return (
    <main id="main-content">
      <div className="wrap" style={{ padding: "72px 16px" }}>
        {locale === "en" ? (
          <>
            <h1>Nothing is published here yet</h1>
            <p>No workspace has been set up. Create one in Studio, then build the public site again.</p>
          </>
        ) : (
          <>
            <h1>ยังไม่มีเว็บไซต์ที่เผยแพร่</h1>
            <p>ยังไม่ได้สร้างเวิร์กสเปซ สร้างใน Studio แล้วสร้างเว็บไซต์สาธารณะอีกครั้ง</p>
          </>
        )}
      </div>
    </main>
  );
}
