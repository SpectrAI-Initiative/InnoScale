import { Link } from "react-router";

export function NotFoundPage() {
  return (
    <main className="grid h-screen place-items-center text-sm text-muted-foreground">
      <div className="text-center">
        <h1 className="text-lg font-semibold text-foreground">404</h1>
        <p className="mt-2">找不到这个页面</p>
        <Link to="/" className="mt-4 inline-block underline underline-offset-4">
          返回首页
        </Link>
      </div>
    </main>
  );
}
