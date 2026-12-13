import Login from "@/components/Login";

// The door's fallback for the sign-in page: Studio's own page, whichever workspace the link names. `plan` is for a page that looks
// different by plan; this one does not.
export default function EditionLogin(_props: { plan?: string }) {
  return <Login />;
}
