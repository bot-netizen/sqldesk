import User from "@/services/user";

/*
  The profile page's view of a user.

  `User.convertUserInfo` keeps what the forms need and drops the rest. The
  profile also reads three things the same answer already carries -- when the
  person was last seen, when they joined, and whether they have a password
  (`auth_type`) -- so they are kept here rather than asked for again. Every
  response that replaces the user on this page (a save, enable, disable) goes
  through this too, or the header would lose its "seen" chip after a save.
*/
export default function toProfileUser(data) {
  return {
    ...User.convertUserInfo(data),
    activeAt: data.active_at || null,
    createdAt: data.created_at || null,
    authType: data.auth_type || null,
  };
}
