"use client";

import { useCallback, useEffect, useState } from "react";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/Card";
import { Button } from "@/components/ui/Button";
import { Input } from "@/components/ui/Input";
import { supabase } from "@/lib/supabase";

interface Company {
  id: string;
  name: string;
  domain: string;
  join_policy: "auto" | "approval";
}
interface Affiliation {
  id: string;
  user_id: string;
  email: string;
  role: "admin" | "staff";
  status: "pending" | "approved" | "revoked";
}
interface AuditRow {
  id: number;
  affiliation_id: string;
  action: string;
  at: string;
}

interface State {
  company: Company | null;
  mine: Affiliation | null;
  people: Affiliation[];
  audit: AuditRow[];
  refusal: string;
}

// Row level security decides what comes back: staff see their own row, admins see the company's.
async function readState(): Promise<State> {
  const empty: State = { company: null, mine: null, people: [], audit: [], refusal: "" };
  const { data: user } = await supabase.auth.getUser();
  const found = await supabase.rpc("company_for_my_domain");
  if (found.error) return { ...empty, refusal: found.error.message };
  const company: Company | null = found.data?.[0] ?? null;
  if (!company) return empty;
  const [people, audit] = await Promise.all([
    supabase.from("company_affiliations").select("*").eq("company_id", company.id).order("requested_at"),
    supabase.from("affiliation_audit").select("*").eq("company_id", company.id).order("id", { ascending: false }),
  ]);
  const rows = (people.data ?? []) as Affiliation[];
  return {
    ...empty,
    company,
    people: rows,
    mine: rows.find((p) => p.user_id === user.user?.id) ?? null,
    audit: (audit.data ?? []) as AuditRow[],
  };
}

export default function CompanyPage() {
  const [state, setState] = useState<State | null>(null);
  const [name, setName] = useState("");
  const [auto, setAuto] = useState(false);
  const [error, setError] = useState("");

  const load = useCallback(() => readState().then(setState), []);
  useEffect(() => {
    load();
  }, [load]);

  async function act(call: PromiseLike<{ error: { message: string } | null }>) {
    setError("");
    const result = await call;
    if (result.error) setError(result.error.message);
    await load();
  }

  if (!state) return <p className="text-sm text-gray-600">Loading...</p>;
  const { company, mine, people, audit, refusal } = state;
  const isAdmin = mine?.role === "admin" && mine.status === "approved";
  const emailOf = (id: string) => people.find((p) => p.id === id)?.email ?? "a former member";

  return (
    <div className="max-w-3xl space-y-6">
      {(error || refusal) && (
        <p role="alert" className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
          {error || refusal}
        </p>
      )}

      {!company && !refusal && (
        <Card>
          <CardHeader>
            <CardTitle>Claim your company</CardTitle>
          </CardHeader>
          <CardContent>
            <form
              className="space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                act(supabase.rpc("claim_company", { p_name: name, p_join_policy: auto ? "auto" : "approval" }));
              }}
            >
              <p className="text-sm text-gray-600">
                The company is tied to the domain of your confirmed email address, and you become its admin.
              </p>
              <Input label="Company name" aria-label="Company name" value={name} required minLength={2}
                onChange={(e) => setName(e.target.value)} />
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={auto} onChange={(e) => setAuto(e.target.checked)} />
                Add staff with a company email without asking me
              </label>
              <Button type="submit">Claim company</Button>
            </form>
          </CardContent>
        </Card>
      )}

      {company && (
        <Card>
          <CardHeader>
            <CardTitle>
              {company.name} <span className="font-normal text-gray-500">@{company.domain}</span>
            </CardTitle>
          </CardHeader>
          <CardContent className="space-y-3">
            {mine ? (
              <p className="text-sm" data-testid="my-affiliation">
                You are {mine.role}, {mine.status}.
              </p>
            ) : (
              <Button onClick={() => act(supabase.rpc("join_company"))}>Ask to join</Button>
            )}
          </CardContent>
        </Card>
      )}

      {isAdmin && (
        <>
          <Card>
            <CardHeader>
              <CardTitle>Staff</CardTitle>
            </CardHeader>
            <CardContent>
              <table className="w-full text-sm" data-testid="staff">
                <tbody className="divide-y divide-gray-100">
                  {people.map((person) => (
                    <tr key={person.id}>
                      <td className="py-2">{person.email}</td>
                      <td>{person.role}</td>
                      <td data-testid={`status-${person.email}`}>{person.status}</td>
                      <td className="space-x-2 text-right">
                        {person.user_id !== mine.user_id && person.status !== "approved" && (
                          <Button size="sm" onClick={() => act(supabase.rpc("decide_affiliation", { p_affiliation: person.id, p_decision: "approve" }))}>
                            Approve
                          </Button>
                        )}
                        {person.user_id !== mine.user_id && person.status !== "revoked" && (
                          <Button size="sm" variant="outline" onClick={() => act(supabase.rpc("decide_affiliation", { p_affiliation: person.id, p_decision: "revoke" }))}>
                            Revoke
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>History</CardTitle>
            </CardHeader>
            <CardContent>
              <ul className="space-y-1 text-sm text-gray-700" data-testid="audit">
                {audit.map((row) => (
                  <li key={row.id}>
                    {new Date(row.at).toLocaleString("en-GB")}: {row.action.replace("_", " ")}, {emailOf(row.affiliation_id)}
                  </li>
                ))}
              </ul>
            </CardContent>
          </Card>
        </>
      )}
    </div>
  );
}
