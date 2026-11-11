// ─────────────────────────────────────────────────────────────────────────────
//  Role targeting & intelligent title matching
//
//  Two jobs:
//   1. Provide the SEARCH QUERIES fed to each portal (the roles we hunt for).
//   2. CLASSIFY a scraped job title into one of our target roles — or reject it.
//      Searching "product manager" still returns "project manager", "product
//      marketing manager", etc.; the classifier keeps only genuine matches and
//      labels each job with a canonical `matched_role` for the summary.
//
//  Order matters: the most specific roles (AI/ML variants, "AI Product
//  Manager") are listed BEFORE generic ones ("Product Manager") so a title is
//  labelled with its most precise role. First match wins.
// ─────────────────────────────────────────────────────────────────────────────

export interface RoleDef {
  role: string;            // canonical label → stored as matched_role
  queries: string[];       // search strings sent to portals
  include: RegExp[];       // title matches any → candidate for this role
  exclude?: RegExp[];      // title matches any → NOT this role (false positives)
}

// Two search sets (see targetQueries): SENIOR_ROLE_DEFS are the AI/product/
// senior roles LinkedIn is good at; MASS_ROLE_DEFS are the entry-level roles
// JobFlow's candidates mostly want, which Naukri covers far better (measured:
// "HR Executive" in Ranchi, 20 Naukri results against 2 for Raipur on
// LinkedIn). Classification still uses both, senior first.
//
// AI / ML family first (most specific), so "AI Product Manager" ≠ "Product Manager".
const SENIOR_ROLE_DEFS: RoleDef[] = [
  {
    role: 'AI Product Manager',
    queries: ['AI Product Manager'],
    include: [/\bai\b.*product manager/i, /product manager.*\bai\b/i, /\b(genai|ml)\s+product manager/i],
  },
  {
    role: 'Machine Learning Engineer',
    queries: ['Machine Learning Engineer', 'ML Engineer'],
    include: [/\bmachine learning engineer\b/i, /\bml engineer\b/i, /\bmle\b/i],
  },
  {
    role: 'GenAI Engineer',
    queries: ['GenAI Engineer', 'Generative AI Engineer'],
    include: [/\bgen(erative)?\s*-?\s*ai\b.*(engineer|developer)/i, /\bgenai\b/i],
  },
  {
    role: 'LLM Engineer',
    queries: ['LLM Engineer', 'Large Language Model Engineer'],
    include: [/\bllm(s)?\b/i, /large language model/i],
  },
  {
    role: 'Prompt Engineer',
    queries: ['Prompt Engineer'],
    include: [/\bprompt engineer(ing)?\b/i],
  },
  {
    role: 'NLP Engineer',
    queries: ['NLP Engineer'],
    include: [/\bnlp\b/i, /natural language processing/i],
  },
  {
    role: 'Computer Vision Engineer',
    queries: ['Computer Vision Engineer'],
    include: [/\bcomputer vision\b/i, /\bcv engineer\b/i],
  },
  {
    role: 'MLOps Engineer',
    queries: ['MLOps Engineer'],
    include: [/\bml\s*ops\b/i, /\bmlops\b/i],
  },
  {
    role: 'AI Research Engineer',
    queries: ['AI Research Engineer', 'Research Scientist AI', 'Applied Scientist'],
    include: [/\b(ai|ml|machine learning)\b.*research/i, /research\s+(engineer|scientist).*\b(ai|ml|nlp|deep learning)\b/i, /\bapplied scientist\b/i, /\bresearch scientist\b/i],
  },
  {
    role: 'AI Solutions Architect',
    queries: ['AI Solutions Architect'],
    include: [/\bai\b.*solutions?\s+architect/i, /solutions?\s+architect.*\bai\b/i],
  },
  {
    role: 'AI Consultant',
    queries: ['AI Consultant'],
    include: [/\bai\b.*consultant/i, /\bgenai\b.*consultant/i],
  },
  {
    role: 'Applied AI Engineer',
    queries: ['Applied AI Engineer'],
    include: [/\bapplied\s+(ai|machine learning)\b.*(engineer|scientist)/i],
  },
  {
    role: 'Data & AI Engineer',
    queries: ['Data and AI Engineer'],
    include: [/\bdata\s*(&|and)\s*ai\b/i],
  },
  {
    role: 'AI Engineer',
    queries: ['AI Engineer', 'Artificial Intelligence Engineer', 'Deep Learning Engineer'],
    include: [/\bai engineer\b/i, /artificial intelligence engineer/i, /\bdeep learning engineer\b/i, /\b(ai|ml)\s+(developer|scientist)\b/i, /\bartificial intelligence\b.*(developer|specialist)/i],
  },
  {
    // Catch-all for "all other AI related profiles" not matched by the specific
    // roles above. Broad but AI-anchored so non-AI titles don't slip in.
    role: 'AI/ML (Other)',
    queries: ['AI Developer', 'AI Specialist', 'AI Architect', 'Agentic AI Engineer', 'Conversational AI Engineer', 'RAG Engineer', 'Machine Learning Scientist'],
    include: [
      /\bagentic\b/i,
      /\brag engineer\b/i,
      /\bconversational ai\b/i,
      /\bgenerative ai\b/i,
      /\bai\s*\/?\s*ml\b/i,
      /\b(ai|ml)\s+(developer|specialist|architect|lead|analyst|trainer|ops|scientist|researcher|consultant)\b/i,
      // "AI <something> Engineer/Developer/…" e.g. "AI Solutions Developer".
      // \bai\b keeps it AI-anchored so words like "Chennai"/"Air" never match.
      /\bai\b[\w\s\/&,-]{0,24}(engineer|developer|specialist|architect|scientist|consultant|lead|analyst|researcher)\b/i,
      /\bmachine learning\s+(scientist|architect|specialist|lead|researcher)\b/i,
      /\bartificial intelligence\b/i,
    ],
  },

  // ── Non-AI target roles ────────────────────────────────────────────────────
  {
    role: 'SDE 2',
    queries: ['SDE 2', 'Software Development Engineer II', 'Software Engineer II'],
    include: [/\bsde[\s-]?(2|ii)\b/i, /software development engineer[\s-]*(2|ii)\b/i, /software engineer[\s-]*(2|ii)\b/i, /\bsde[\s-]?l?2\b/i],
  },
  {
    role: 'Engineering Manager',
    queries: ['Engineering Manager'],
    include: [/\bengineering manager\b/i, /\bhead of engineering\b/i, /\bdirector of engineering\b/i, /\bmanager,?\s+engineering\b/i],
  },
  {
    role: 'Data Scientist',
    queries: ['Data Scientist'],
    include: [/\bdata scientist\b/i],
    exclude: [/\bdata science (intern|trainee)\b/i],
  },
  {
    role: 'AI Product Manager', // safety: caught above, kept for clarity
    queries: [],
    include: [],
  },
  {
    // Must precede the generic Product Manager (it contains "product manager").
    role: 'Digital Product Manager',
    queries: ['Digital Product Manager'],
    include: [/\bdigital product manager\b/i],
  },
  {
    role: 'Product Solutions Manager',
    queries: ['Product Solutions Manager', 'Product Solution Manager'],
    include: [/\bproduct solutions?\s+manager\b/i],
  },
  {
    role: 'Product Solutions Specialist',
    queries: ['Product Solutions Specialist', 'Product Solution Specialist'],
    include: [/\bproduct solutions?\s+specialist\b/i],
  },
  {
    role: 'Product Manager',
    queries: ['Product Manager', 'Senior Product Manager', 'Associate Product Manager'],
    include: [/\bproduct manager\b/i, /\bproduct owner\b/i, /\b(a|g)pm\b/i],
    exclude: [/project manager/i, /program manager/i, /product marketing/i, /technical program/i],
  },
  {
    role: 'UI/UX Designer',
    queries: ['UI UX Designer', 'Product Designer', 'UX Designer'],
    include: [/\bui\s*\/?\s*ux\b/i, /\bux\s*\/?\s*ui\b/i, /\bux designer\b/i, /\bui designer\b/i, /\bproduct designer\b/i, /\buser experience designer\b/i, /\binteraction designer\b/i],
  },
  {
    role: 'Business Analyst',
    queries: ['Business Analyst'],
    include: [/\bbusiness analyst\b/i, /\bbusiness systems analyst\b/i],
    exclude: [/\bdata analyst\b/i],
  },
  {
    role: 'Sales Head',
    queries: ['Sales Head', 'Head of Sales', 'VP Sales'],
    include: [/\bsales head\b/i, /\bhead[\s,]+(of\s+)?sales\b/i, /\bvp[\s,]+(of\s+)?sales\b/i, /\bvice president[\s,]+(of\s+)?sales\b/i, /\bdirector[\s,]+(of\s+)?sales\b/i, /\bnational sales (head|manager|director)\b/i, /\bchief (revenue|sales) officer\b/i],
  },
  {
    role: 'Sales Growth Lead',
    queries: ['Sales Growth Lead', 'Growth Lead', 'Growth Manager'],
    include: [/\b(sales\s+)?growth\s+(lead|manager|head)\b/i, /\bsales growth\b/i, /\blead[\s,]+growth\b/i],
  },
  {
    // Covers "Senior Customer Success Manager" too (contains the phrase).
    role: 'Customer Success Manager',
    queries: ['Customer Success Manager', 'Senior Customer Success Manager'],
    include: [/\bcustomer success manager\b/i, /\bcustomer success\s+(lead|head|director)\b/i],
  },
  {
    // Covers "Senior Key Account Manager" too.
    role: 'Key Account Manager',
    queries: ['Key Account Manager', 'Senior Key Account Manager'],
    include: [/\bkey account manager\b/i],
  },
  {
    // Fintech-adjacent risk role.
    role: 'Credit Risk Analyst',
    queries: ['Credit Risk Analyst', 'Credit Risk Manager'],
    include: [/\bcredit risk\b/i],
  },
  {
    role: 'Automotive Design Engineer',
    queries: ['Automotive Design Engineer'],
    include: [/\bautomotive\b.*\bdesign engineer\b/i, /\bautomotive design\b/i, /\bvehicle design engineer\b/i],
  },
];

const MASS_ROLE_DEFS: RoleDef[] = [
  // ── Mass-market / early-career roles ──────────────────────────────────────
  //  JobFlow's candidates are mostly freshers and 1-3 year HR, operations,
  //  accounts, customer care and junior tech people in tier-2 cities. The
  //  roles above are senior/AI and matched almost none of them, so these jobs
  //  were being dropped at the role filter before they ever reached Supabase.
  //
  //  Sources: ingestion/role-queries.json in the JobFlow app (73 queries
  //  derived from 95 real parsed CVs, with a `demand` count each), plus an
  //  explicit list of adjacent mass-market titles.
  //
  //  Every `role` string here is matched by JobFlow's own detectJobArchetype()
  //  (app commits 45802a4 and 21d9244) — jobArchetype() falls back to
  //  matched_role when a job title isn't classifiable, so renaming one of
  //  these would hide those jobs from the candidates they are for.
  //
  //  ORDER IS LOAD-BEARING (first match wins): specific before generic, e.g.
  //  "HR Operations Executive" before "Operations Executive", "Customer
  //  Relationship Executive" before "Relationship Executive", "Junior
  //  Accountant"/"Tally Accountant" before plain "Accountant".
  {
    role: 'HR Operations Executive',
    queries: ['HR Operations Executive'],
    include: [/\bhr\s+operations?\b.*\b(executive|exec|associate|specialist)\b/i, /\bhr\s*ops\b/i],
  },
  {
    role: 'Talent Acquisition Manager',
    queries: ['Talent Acquisition Manager'],
    include: [/\btalent acquisition\b.*\b(manager|lead|head)\b/i],
  },
  {
    role: 'Talent Acquisition Specialist',
    queries: ['Talent Acquisition Specialist'],
    include: [/\btalent acquisition\b.*\bspecialist\b/i],
  },
  {
    role: 'Talent Acquisition Associate',
    queries: ['Talent Acquisition Associate'],
    include: [/\btalent acquisition\b.*\bassociate\b/i],
  },
  {
    role: 'Talent Acquisition Executive',
    queries: ['Talent Acquisition Executive'],
    include: [/\btalent acquisition\b.*\b(executive|exec)\b/i, /\btalent acquisition\b(?!.*\b(manager|lead|head|specialist|associate|partner)\b)/i],
  },
  {
    role: 'Recruitment Team Lead',
    queries: ['Recruitment Team Lead'],
    include: [/\brecruit(ment|ing)\b.*\bteam\s*lead\b/i, /\bteam\s*lead\b.*\brecruit/i],
  },
  {
    role: 'Recruitment Consultant',
    queries: ['Recruitment Consultant'],
    include: [/\brecruit(ment|ing)\s+consultant\b/i],
  },
  {
    role: 'Recruitment Coordinator',
    queries: ['Recruitment Coordinator'],
    include: [/\brecruit(ment|ing)\s+coordinator\b/i],
  },
  {
    role: 'Recruitment Executive',
    queries: ['Recruitment Executive'],
    include: [/\brecruit(ment|ing)\s+(executive|exec)\b/i, /\bexecutive\s*[-–]\s*recruit/i],
  },
  {
    role: 'US IT Recruiter',
    queries: ['US IT Recruiter'],
    include: [/\bus\s+it\s+recruiter\b/i, /\bus\s+recruiter\b/i],
  },
  {
    role: 'IT Recruiter',
    queries: ['IT Recruiter'],
    include: [/\bit\s+recruiter\b/i, /\bit\s+recruitment\b/i],
  },
  {
    role: 'Technical Recruiter',
    queries: ['Technical Recruiter'],
    include: [/\btechnical\s+recruiter\b/i, /\btech\s+recruiter\b/i],
  },
  {
    role: 'HR Recruiter',
    queries: ['HR Recruiter'],
    include: [/\bhr\s+recruiter\b/i, /\brecruiter\b/i],
    exclude: [/\b(us|it|technical|tech)\s+recruiter\b/i],
  },
  {
    role: 'HR Business Partner',
    queries: ['HR Business Partner'],
    include: [/\bhr\s*bp\b/i, /\bhr\s+business\s+partner\b/i, /\bhuman resources?\s+business\s+partner\b/i],
  },
  {
    role: 'HR Generalist',
    queries: ['HR Generalist'],
    include: [/\bhr\s+generalist\b/i, /\bhuman resources?\s+generalist\b/i],
  },
  {
    role: 'HR Coordinator',
    queries: ['HR Coordinator'],
    include: [/\bhr\s+coordinator\b/i, /\bcoordinator\b.{0,4}\b(hr|human resources?)\b/i],
  },
  {
    role: 'HR Assistant',
    queries: ['HR Assistant'],
    include: [/\bhr\s+assistant\b/i],
  },
  {
    role: 'HR Intern',
    queries: ['HR Intern'],
    include: [/\bhr\s+intern(ship)?\b/i, /\bhuman resources?\s+intern\b/i],
  },
  {
    role: 'HR Manager',
    queries: ['HR Manager'],
    include: [/\bhr\s+manager\b/i, /\bhuman resources?\s+manager\b/i, /\bmanager\s*[-–]\s*hr\b/i],
  },
  {
    role: 'HR Executive',
    queries: ['HR Executive'],
    include: [
      /\bhr\s+(executive|exec|exe)\b/i, /\b(executive|exec)\s*[-–]?\s*hr\b/i,
      // Naukri phrasings: "Trainee/Executive (Human Resources)",
      // "Human Resources - Trainee/Executive"
      /\bhuman resources?\b.{0,20}\b(executive|exec)\b/i, /\b(executive|exec)\b.{0,20}\bhuman resources?\b/i,
    ],
  },
  {
    role: 'Staffing Coordinator',
    queries: ['Staffing Coordinator'],
    include: [/\bstaffing\s+(coordinator|executive|specialist)\b/i],
  },
  {
    role: 'Payroll Executive',
    queries: ['Payroll Executive'],
    include: [/\bpayroll\b.*\b(executive|exec|associate|specialist|officer)\b/i, /\b(executive|exec|associate|officer)\b.{0,15}\bpayroll\b/i, /\bpayroll\s+administrator\b/i],
  },
  {
    role: 'Junior Accountant',
    queries: ['Junior Accountant'],
    include: [/\b(junior|jr\.?|trainee)\s+accountant\b/i],
  },
  {
    role: 'Tally Accountant',
    queries: ['Tally Accountant'],
    include: [/\btally\b.*\b(accountant|executive|operator)\b/i, /\baccountant\b.*\btally\b/i],
  },
  {
    role: 'GST Accountant',
    queries: ['GST Accountant'],
    include: [/\bgst\b.*\b(accountant|executive|officer)\b/i, /\baccountant\b.*\bgst\b/i],
  },
  {
    role: 'Accounts Payable/Receivable Executive',
    queries: ['Accounts Payable/Receivable Executive'],
    include: [/\baccounts?\s+(payable|receivable)\b/i, /\b(ap|ar)\s+executive\b/i],
  },
  {
    role: 'Accounts Executive',
    queries: ['Accounts Executive'],
    include: [/\baccounts?\s+(executive|exec)\b/i, /\b(executive|exec)\s*[-–]\s*accounts?\b/i],
  },
  {
    role: 'Accounts Assistant',
    queries: ['Accounts Assistant'],
    include: [/\baccounts?\s+assistant\b/i],
  },
  {
    role: 'Accounts Officer',
    queries: ['Accounts Officer'],
    include: [/\baccounts?\s+officer\b/i],
  },
  {
    role: 'Finance Executive',
    queries: ['Finance Executive'],
    include: [/\bfinance\s+(executive|exec|associate)\b/i, /\b(executive|exec)\s*[-–]\s*finance\b/i],
  },
  {
    role: 'Financial Analyst',
    queries: ['Financial Analyst'],
    include: [/\bfinancial\s+analyst\b/i, /\bfinance\s+analyst\b/i],
  },
  {
    role: 'Billing Executive',
    queries: ['Billing Executive'],
    include: [/\bbilling\b.*\b(executive|exec|associate|assistant|officer)\b/i],
  },
  {
    role: 'Audit Assistant',
    queries: ['Audit Assistant'],
    include: [/\baudit\s+(assistant|associate|trainee)\b/i, /\bassistant\s+auditor\b/i],
  },
  {
    role: 'Loan Processing Officer',
    queries: ['Loan Processing Officer'],
    include: [/\bloan\s+processing\b/i, /\bloan\s+process(or|ing)\s+(officer|executive)\b/i],
  },
  {
    role: 'Loan Officer',
    queries: ['Loan Officer'],
    include: [/\bloan\s+officer\b/i, /\bloan\s+executive\b/i],
  },
  {
    role: 'Underwriter',
    queries: ['Underwriter'],
    include: [/\bunderwrit(er|ing)\b/i],
  },
  {
    role: 'Collection Executive',
    queries: ['Collection Executive'],
    include: [/\bcollections?\b.*\b(executive|exec|associate|agent)\b/i],
  },
  {
    role: 'Collection Officer',
    queries: ['Collection Officer'],
    include: [/\bcollections?\b.*\b(officer|manager)\b/i],
  },
  {
    role: 'Accountant',
    queries: ['Accountant'],
    include: [/\baccountant\b/i],
    exclude: [/\b(junior|jr\.?|trainee|tally|gst|senior|chartered)\b/i],
  },
  {
    role: 'MIS Executive',
    queries: ['MIS Executive'],
    include: [/\bmis\b.*\b(executive|exec|officer)\b/i],
  },
  {
    role: 'MIS Analyst',
    queries: ['MIS Analyst'],
    include: [/\bmis\b.*\banalyst\b/i],
  },
  {
    role: 'Back Office Executive',
    queries: ['Back Office Executive'],
    include: [/\bback\s*office\b/i],
  },
  {
    role: 'Data Entry Operator',
    queries: ['Data Entry Operator'],
    include: [/\bdata\s+entry\b.*\boperator\b/i],
  },
  {
    role: 'Data Entry Executive',
    queries: ['Data Entry Executive'],
    include: [/\bdata\s+entry\b/i],
    exclude: [/\boperator\b/i],
  },
  {
    role: 'Computer Operator',
    queries: ['Computer Operator'],
    include: [/\bcomputer\s+operator\b/i],
  },
  {
    role: 'Administrative Assistant',
    queries: ['Administrative Assistant'],
    include: [/\badministrative\s+assistant\b/i, /\badmin\s+assistant\b/i],
  },
  {
    role: 'Office Assistant',
    queries: ['Office Assistant'],
    include: [/\boffice\s+assistant\b/i, /\boffice\s+boy\b/i],
  },
  {
    role: 'Front Office Executive',
    queries: ['Front Office Executive'],
    include: [/\bfront\s*office\b/i, /\bfront\s*desk\b/i],
  },
  {
    role: 'Receptionist',
    queries: ['Receptionist'],
    include: [/\breceptionist\b/i],
  },
  {
    role: 'Admin Executive',
    queries: ['Admin Executive'],
    include: [/\badmin(istration)?\s+(executive|exec|officer)\b/i, /\b(executive|exec)\s*[-–]\s*admin/i],
  },
  {
    role: 'KYC Analyst',
    queries: ['KYC Analyst'],
    include: [/\bkyc\b/i],
  },
  {
    role: 'Background Verification Executive',
    queries: ['Background Verification Executive'],
    include: [/\bbackground\s+verification\b/i, /\bbgv\b/i],
  },
  {
    role: 'Branch Operations Executive',
    queries: ['Branch Operations Executive'],
    include: [/\bbranch\s+operations?\b/i],
  },
  {
    role: 'Warehouse Operations Executive',
    queries: ['Warehouse Operations Executive'],
    include: [/\bwarehouse\b/i],
  },
  {
    role: 'Retail Operations Manager',
    queries: ['Retail Operations Manager'],
    include: [/\bretail\s+operations?\b.*\bmanager\b/i],
  },
  {
    role: 'Supply Chain Executive',
    queries: ['Supply Chain Executive'],
    include: [/\bsupply\s+chain\b/i],
  },
  {
    role: 'Logistics Coordinator',
    queries: ['Logistics Coordinator'],
    include: [/\blogistics\b/i],
  },
  {
    role: 'Purchase Executive',
    queries: ['Purchase Executive'],
    include: [/\bpurchase\b.*\b(executive|exec|officer|assistant)\b/i, /\bprocurement\s+(executive|assistant)\b/i],
  },
  {
    role: 'Inventory Executive',
    queries: ['Inventory Executive'],
    include: [/\binventory\b/i],
  },
  {
    role: 'Store Executive',
    queries: ['Store Executive'],
    include: [/\bstores?\s+(executive|exec|officer|assistant|keeper)\b/i],
  },
  {
    role: 'Dispatch Executive',
    queries: ['Dispatch Executive'],
    include: [/\bdispatch\b/i],
  },
  {
    role: 'Quality Control Executive',
    queries: ['Quality Control Executive'],
    include: [/\bquality\s+(control|assurance)\b.*\b(executive|exec|officer|inspector)\b/i, /\bqc\s+(executive|officer|inspector)\b/i],
  },
  {
    role: 'Production Supervisor',
    queries: ['Production Supervisor'],
    include: [/\bproduction\b.*\b(supervisor|incharge|in-charge)\b/i],
  },
  {
    role: 'Process Associate',
    queries: ['Process Associate'],
    include: [/\bprocess\s+associate\b/i],
    // "Non Voice Process Associate" is a BPO role, handled in the customer block.
    exclude: [/\bnon[\s-]?voice\b/i],
  },
  {
    role: 'Process Executive',
    queries: ['Process Executive'],
    include: [/\bprocess\s+(executive|exec)\b/i],
    // Ditto — "Non Voice Process Executive" is its own (BPO) role below.
    exclude: [/\bnon[\s-]?voice\b/i],
  },
  {
    role: 'Management Trainee',
    queries: ['Management Trainee'],
    include: [/\bmanagement\s+trainee\b/i, /\bgraduate\s+trainee\b/i, /\bmanagement\s+intern\b/i],
  },
  {
    role: 'Operations Analyst',
    queries: ['Operations Analyst'],
    include: [/\boperations?\s+analyst\b/i],
  },
  {
    role: 'Operations Coordinator',
    queries: ['Operations Coordinator'],
    include: [/\boperations?\s+coordinator\b/i],
  },
  {
    role: 'Operations Manager',
    queries: ['Operations Manager'],
    include: [/\boperations?\s+manager\b/i, /\bmanager\s*[-–]\s*operations?\b/i],
  },
  {
    role: 'Operations Executive',
    queries: ['Operations Executive'],
    include: [/\boperations?\s+(executive|exec|associate|officer)\b/i, /\b(executive|exec)\s*[-–]\s*operations?\b/i],
  },
  {
    role: 'Customer Relationship Executive',
    queries: ['Customer Relationship Executive'],
    include: [/\bcustomer\s+relationship\b/i],
  },
  {
    role: 'Customer Support Executive',
    queries: ['Customer Support Executive'],
    include: [/\bcustomer\s+support\b/i],
  },
  {
    role: 'Customer Care Executive',
    queries: ['Customer Care Executive'],
    include: [/\bcustomer\s+care\b/i],
  },
  {
    role: 'Customer Service Executive',
    queries: ['Customer Service Executive'],
    include: [/\bcustomer\s+service\b/i],
  },
  {
    role: 'Non Voice Process Executive',
    queries: ['Non Voice Process Executive'],
    include: [/\bnon[\s-]?voice\b/i],
  },
  {
    role: 'Team Leader BPO',
    queries: ['Team Leader BPO'],
    include: [/\bteam\s+(leader|lead)\b.*\b(bpo|process|voice|call)\b/i, /\b(bpo|call\s*cent(er|re))\b.*\bteam\s+(leader|lead)\b/i],
  },
  {
    role: 'Quality Analyst BPO',
    queries: ['Quality Analyst BPO'],
    include: [/\bquality\s+analyst\b.*\b(bpo|process|voice|call)\b/i, /\b(bpo|call\s*cent(er|re))\b.*\bquality\s+analyst\b/i],
  },
  {
    role: 'BPO Executive',
    queries: ['BPO Executive'],
    include: [/\bbpo\b/i, /\bcall\s*cent(er|re)\b/i, /\bvoice\s+process\b/i, /\btele\s*caller\b/i],
    // A "Telecaller / Tele Sales Executive" posting is a sales job that happens
    // to use the telecaller word; let the sales role claim it.
    exclude: [/\btele[\s-]?sales\b/i],
  },
  {
    role: 'Business Development Executive',
    queries: ['Business Development Executive'],
    include: [/\bbusiness\s+development\b.*\b(executive|exec|officer)\b/i, /\bbde\b/i],
  },
  {
    role: 'Business Development Associate',
    queries: ['Business Development Associate'],
    include: [/\bbusiness\s+development\b.*\bassociate\b/i, /\bbda\b/i],
  },
  {
    role: 'Tele Sales Executive',
    queries: ['Tele Sales Executive'],
    include: [/\btele[\s-]?sales\b/i, /\btele[\s-]?calling\b/i],
  },
  {
    role: 'Field Sales Executive',
    queries: ['Field Sales Executive'],
    include: [/\bfield\s+sales\b/i],
  },
  {
    role: 'Inside Sales Executive',
    queries: ['Inside Sales Executive'],
    include: [/\binside\s+sales\b/i],
  },
  {
    role: 'Branch Sales Officer',
    queries: ['Branch Sales Officer'],
    include: [/\bbranch\s+sales\b/i, /\bbranch\s+relationship\s+officer\b/i],
  },
  {
    role: 'Retail Sales Associate',
    queries: ['Retail Sales Associate'],
    include: [/\bretail\s+sales\b/i, /\bsales\s+associate\b/i],
  },
  {
    role: 'Relationship Manager',
    queries: ['Relationship Manager'],
    include: [/\brelationship\s+manager\b/i],
    exclude: [/\bcustomer\s+relationship\b/i],
  },
  {
    role: 'Relationship Executive',
    queries: ['Relationship Executive'],
    include: [/\brelationship\s+(executive|exec|officer)\b/i],
    exclude: [/\bcustomer\s+relationship\b/i, /\bbranch\s+relationship\s+officer\b/i],
  },
  {
    role: 'Sales Coordinator',
    queries: ['Sales Coordinator'],
    include: [/\bsales\s+coordinator\b/i],
  },
  {
    role: 'Store Manager',
    queries: ['Store Manager'],
    include: [/\bstore\s+manager\b/i],
  },
  {
    role: 'Education Counsellor',
    queries: ['Education Counsellor'],
    include: [/\b(education|admission|academic|career)\s+counsell?or\b/i],
  },
  {
    role: 'Sales Executive',
    queries: ['Sales Executive'],
    include: [/\bsales\s+(executive|exec|officer|representative)\b/i, /\b(executive|exec)\s*[-–]\s*sales\b/i],
  },
  {
    role: 'Digital Marketing Intern',
    queries: ['Digital Marketing Intern'],
    include: [/\bdigital\s+marketing\b.*\bintern(ship)?\b/i],
  },
  {
    role: 'Digital Marketing Executive',
    queries: ['Digital Marketing Executive'],
    include: [/\bdigital\s+marketing\b/i],
  },
  {
    role: 'SEO Executive',
    queries: ['SEO Executive'],
    include: [/\bseo\b/i],
  },
  {
    role: 'Social Media Executive',
    queries: ['Social Media Executive'],
    include: [/\bsocial\s+media\b/i],
  },
  {
    role: 'Content Writer',
    queries: ['Content Writer'],
    include: [/\bcontent\s+(writer|writing)\b/i, /\bcopywriter\b/i],
  },
  {
    role: 'Marketing Intern',
    queries: ['Marketing Intern'],
    include: [/\bmarketing\b.*\bintern(ship)?\b/i],
  },
  {
    role: 'Marketing Executive',
    queries: ['Marketing Executive'],
    include: [/\bmarketing\s+(executive|exec|associate|officer)\b/i],
  },
  {
    role: 'Graphic Designer',
    queries: ['Graphic Designer'],
    include: [/\bgraphic\s+design(er)?\b/i],
  },
  {
    role: 'Video Editor',
    queries: ['Video Editor'],
    include: [/\bvideo\s+editor\b/i, /\bmotion\s+graphic/i],
  },
  {
    role: 'Data Analyst Trainee',
    queries: ['Data Analyst Trainee'],
    include: [/\bdata\s+analyst\b.*\b(trainee|fresher)\b/i],
  },
  {
    role: 'Data Analyst Intern',
    queries: ['Data Analyst Intern'],
    include: [/\bdata\s+analyst\b.*\bintern(ship)?\b/i],
  },
  {
    role: 'Reporting Analyst',
    queries: ['Reporting Analyst'],
    include: [/\breporting\s+analyst\b/i],
  },
  {
    role: 'Power BI Developer',
    queries: ['Power BI Developer'],
    include: [/\bpower\s*bi\b/i],
  },
  {
    role: 'Data Analyst',
    queries: ['Data Analyst'],
    include: [/\bdata\s+analyst\b/i],
    exclude: [/\b(intern|trainee|fresher)\b/i],
  },
  {
    role: 'Junior Software Engineer',
    queries: ['Junior Software Engineer'],
    include: [/\b(junior|jr\.?)\s+software\s+engineer\b/i],
  },
  {
    role: 'Junior Software Developer',
    queries: ['Junior Software Developer'],
    include: [/\b(junior|jr\.?)\s+software\s+developer\b/i],
  },
  {
    role: 'Junior Web Developer',
    queries: ['Junior Web Developer'],
    include: [/\b(junior|jr\.?)\s+web\s+developer\b/i],
  },
  {
    role: 'Junior Frontend Developer',
    queries: ['Junior Frontend Developer'],
    include: [/\b(junior|jr\.?)\s+front[\s-]?end\s+developer\b/i],
  },
  {
    role: 'Junior Full Stack Developer',
    queries: ['Junior Full Stack Developer'],
    include: [/\b(junior|jr\.?)\s+full[\s-]?stack\b/i],
  },
  {
    role: 'Junior Java Developer',
    queries: ['Junior Java Developer'],
    include: [/\b(junior|jr\.?)\s+java\b/i],
  },
  {
    role: 'Associate Software Engineer',
    queries: ['Associate Software Engineer'],
    include: [/\bassociate\s+software\s+engineer\b/i],
  },
  {
    role: 'Software Developer Trainee',
    queries: ['Software Developer Trainee'],
    include: [/\bsoftware\s+(developer|engineer)\s+(trainee|intern)\b/i, /\btrainee\s+software\b/i],
  },
  {
    role: 'MERN Stack Developer',
    queries: ['MERN Stack Developer'],
    include: [/\bmern\b/i, /\bmean\s+stack\b/i],
  },
  {
    role: 'React.js Developer',
    queries: ['React.js Developer'],
    include: [/\breact\.?js\s+developer\b/i],
  },
  {
    role: 'React Developer',
    queries: ['React Developer'],
    include: [/\breact\s+(developer|native\s+developer)\b/i],
  },
  {
    role: 'Frontend Developer',
    queries: ['Frontend Developer'],
    include: [/\bfront[\s-]?end\s+(developer|engineer)\b/i],
  },
  {
    role: 'Full Stack Developer',
    queries: ['Full Stack Developer'],
    include: [/\bfull[\s-]?stack\b/i],
  },
  {
    role: 'API Developer',
    queries: ['API Developer'],
    include: [/\bapi\s+developer\b/i],
  },
  {
    role: 'Python Developer',
    queries: ['Python Developer'],
    include: [/\bpython\s+developer\b/i],
  },
  {
    role: 'PHP Developer',
    queries: ['PHP Developer'],
    include: [/\bphp\s+developer\b/i],
  },
  {
    role: 'Android Developer',
    queries: ['Android Developer'],
    include: [/\bandroid\s+developer\b/i],
  },
  {
    role: 'Flutter Developer',
    queries: ['Flutter Developer'],
    include: [/\bflutter\b/i],
  },
  {
    role: 'Java Developer',
    queries: ['Java Developer'],
    include: [/\bjava\s+developer\b/i],
    exclude: [/\bjavascript\b/i],
  },
  {
    role: '.NET Developer',
    queries: ['.NET Developer'],
    include: [/\.net\s+developer\b/i, /\bdotnet\s+developer\b/i, /\bc#\s+developer\b/i],
  },
  {
    role: 'Manual Tester',
    queries: ['Manual Tester'],
    include: [/\bmanual\s+test(er|ing)\b/i],
  },
  {
    role: 'Software Tester',
    queries: ['Software Tester'],
    include: [/\bsoftware\s+test(er|ing)\b/i],
  },
  {
    role: 'QA Engineer',
    queries: ['QA Engineer'],
    include: [/\bqa\s+(engineer|analyst|tester)\b/i, /\bquality\s+assurance\s+engineer\b/i, /\bautomation\s+test(er|ing)\b/i],
  },
  {
    role: 'Desktop Support Engineer',
    queries: ['Desktop Support Engineer'],
    include: [/\bdesktop\s+support\b/i],
  },
  {
    role: 'IT Support Engineer',
    queries: ['IT Support Engineer'],
    include: [/\bit\s+support\b/i, /\btechnical\s+support\s+engineer\b/i, /\bhelpdesk\b/i, /\bhelp\s+desk\b/i],
  },
  {
    role: 'Network Engineer',
    queries: ['Network Engineer'],
    include: [/\bnetwork\s+(engineer|administrator)\b/i, /\bsystem\s+administrator\b/i, /\bsysadmin\b/i],
  },
  {
    role: 'Junior Developer',
    queries: ['Junior Developer'],
    include: [/\b(junior|jr\.?)\s+(developer|programmer)\b/i],
  },
  {
    role: 'Web Developer',
    queries: ['Web Developer'],
    include: [/\bweb\s+developer\b/i],
  },
  {
    role: 'Software Developer',
    queries: ['Software Developer'],
    include: [/\bsoftware\s+(developer|engineer)\b/i],
    exclude: [/\b(junior|jr\.?|associate|trainee|intern|senior|staff|principal|lead)\b/i, /\bsde[\s-]?(2|ii|3|iii)\b/i],
  },

];

/** Classification order: senior first, so e.g. "AI Product Manager" wins. */
export const ROLE_DEFS: RoleDef[] = [...SENIOR_ROLE_DEFS, ...MASS_ROLE_DEFS];

export type QuerySet = 'senior' | 'mass' | 'all';

/** Deduplicated search queries for one set of roles (default: all of them). */
export function targetQueries(set: QuerySet = 'all'): string[] {
  const defs = set === 'senior' ? SENIOR_ROLE_DEFS : set === 'mass' ? MASS_ROLE_DEFS : ROLE_DEFS;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const def of defs) {
    for (const q of def.queries) {
      const key = q.toLowerCase();
      if (!seen.has(key)) { seen.add(key); out.push(q); }
    }
  }
  return out;
}

/**
 * Classify a job title into a canonical target role, or null if it's not one
 * of the roles we want. First (most-specific) matching role wins.
 */
/**
 * Postings that are not real salaried jobs, whatever their title says.
 * Mass-market searches (especially "Relationship Manager", "Field Sales",
 * "BPO") surface a lot of commission-only agent recruitment and
 * "earn from home" listings; they match the title regexes perfectly well but
 * are not jobs these candidates should be shown. Checked before any role.
 */
const JUNK_POSTING = [
  /\bcommission[\s-]?only\b/i,
  /\bearn\b.{0,20}\bfrom home\b/i,
  /\bwork from home\b.{0,20}\b(earn|income|daily payout)\b/i,
  /\b(insurance|lic)\s+(agent|advisor|advisor recruitment)\b/i,
  /\bagent\s+recruit(ment|er)\b/i,
  /\bbusiness\s+associate\b.{0,20}\binsurance\b/i,
  /\bno\s+(target|experience)\b.{0,15}\bhigh\s+(salary|income)\b/i,
  /\bfreelanc(e|ing)\b.{0,15}\bpart[\s-]?time\b/i,
  /\bdaily\s+payout\b/i,
  /\bunlimited\s+(earning|income)\b/i,
];

export function classifyRole(title: string | null | undefined): string | null {
  if (!title) return null;
  const t = title.trim();
  if (!t) return null;
  if (JUNK_POSTING.some((re) => re.test(t))) return null;
  for (const def of ROLE_DEFS) {
    if (def.include.length === 0) continue;
    if (def.exclude?.some((re) => re.test(t))) continue;
    if (def.include.some((re) => re.test(t))) return def.role;
  }
  return null;
}

/** True when the title matches one of our target roles. */
export function matchesTargetRole(title: string | null | undefined): boolean {
  return classifyRole(title) !== null;
}

/** All canonical role labels (for docs / summary headers). */
export function allRoleLabels(): string[] {
  return [...new Set(ROLE_DEFS.map((d) => d.role))];
}
