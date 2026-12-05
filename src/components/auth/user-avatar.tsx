import { UserRound } from "lucide-react";

export function UserAvatar({ avatar }: { avatar: string | null }) {
  return (
    <span className="account-avatar" aria-hidden="true">
      {avatar ? (
        // eslint-disable-next-line @next/next/no-img-element -- User avatars are small data URLs.
        <img src={avatar} alt="" />
      ) : <UserRound />}
    </span>
  );
}
