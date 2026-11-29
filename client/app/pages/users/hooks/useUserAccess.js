import { useEffect, useState } from "react";
import { axios } from "@/services/axios";

/*
  What this person may do, from `api/users/<id>/access`.

  The request `UserAccess` used to make for itself, lifted to the page so the
  header's role chip and the "What they can do" card read the one answer
  rather than asking twice. `failed` stays quiet: a profile that cannot list
  someone's access should still show the rest of the profile.
*/
export default function useUserAccess(user) {
  const [access, setAccess] = useState(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let current = true;
    setFailed(false);
    axios
      .get(`api/users/${user.id}/access`)
      .then((data) => current && setAccess(data))
      .catch(() => current && setFailed(true));
    return () => {
      current = false;
    };
  }, [user.id]);

  return { access, failed };
}
