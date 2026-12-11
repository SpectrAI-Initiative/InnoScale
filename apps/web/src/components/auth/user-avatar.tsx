import { UserRound } from "lucide-react";

export function UserAvatar({ avatar }: { avatar: string | null }) {
  return (
    <span className="account-avatar" aria-hidden="true">
      {avatar ? (
        <img src={avatar} alt="" />
      ) : <UserRound />}
    </span>
  );
}
