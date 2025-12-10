Yep, this is exactly the kind of thing lawyers will do with tools like Everlaw / Harvey / your law-firm AI.

I’ll give you **categories + concrete example questions** so you can directly use them to test your system.

---

## 1. Case overview / “what’s going on in this matter?”

These are **high-level, synthesis** queries over many docs:

* “Summarize the key facts and allegations in the *Airtech v. Air Rover* matter based on the pleadings and correspondence in our database.”
* “From the documents we have, what are the main defenses the defendants have raised so far?”
* “Give me a neutral case summary I can send to a partner: parties involved, claims, key dates, and current procedural posture.”
* “What relief is the plaintiff seeking across all operative complaints in this case?”
* “List all causes of action asserted in this matter and briefly explain the factual basis for each, using only our case documents.”
* “Based on our files, what are the three biggest risks to our client in this litigation?”

---

## 2. Document retrieval / pinpoint search

These are classic “find the right PDF / email / clause” questions:

* “Find all documents that reference **purchase order SEA201113A**.”
* “Locate any invoices issued to **SE-A ELECTRONICS** between **January 2020 and December 2021**.”
* “Show me all communications between our client and **Air Rover** concerning the product **RULCR120CRX**.”
* “Find the deposition transcript where **Daniel Chun** describes his role as general manager.”
* “Locate all emails mentioning ‘COVID-19’ and ‘border deployment’ in the Early Bird Brief documents.”
* “Give me all letters from opposing counsel in **April 2023** related to discovery disputes.”
* “Find any document where the term ‘force majeure’ appears in the contract with **[Client Name]**.”

---

## 3. Timeline & chronology questions

Lawyers love **timelines**. These questions require stitching multiple docs:

* “Create a timeline of key events in this matter, with dates and document references.”
* “When was the first complaint filed, and what amendments followed? List dates and document IDs.”
* “Show me the sequence of correspondence about the January 29, 2022 order, from initial inquiry to the most recent letter.”
* “When did our client first learn about the alleged defect in the RULCR120CRX units?”
* “Summarize all major case events between **March 1, 2020** and **June 30, 2020** based on the case files.”

---

## 4. Witness / person-centric questions

For depo prep, credibility, roles, etc.:

* “What positions has **Daniel Chun** held at Airtech according to the documents, and what were his responsibilities?”
* “Summarize all references to **Byung Chan Yim** across the case documents: titles, decisions he made, and any allegations involving him.”
* “List all witnesses who have been deposed so far and the main topics they testified about.”
* “What prior inconsistent statements, if any, has **[Witness Name]** made about the reason for terminating the Air Rover relationship?”
* “Give me all documents where **[Person Name]** discusses product quality issues or customer complaints.”

---

## 5. Contract / clause-level questions

For contract review & interpretation within the firm’s corpus:

* “Extract the termination clause from the master supply agreement between Airtech and Air Rover.”
* “Are there any exclusivity provisions in the contracts with **[Distributor Name]**? If so, quote them.”
* “Find all indemnification clauses related to product defects in our agreements with **[Customer/Partner]**.”
* “Summarize the payment terms (due dates, interest, late fees) for the contract governing invoice **A2021080016**.”
* “Locate any clause that restricts the client’s ability to sell directly to end customers.”
* “Show me all documents where warranty obligations for RULCR120CRX are described.”

---

## 6. Discovery / compliance / obligation tracking

These queries are about **who owes what, what’s missing**:

* “What discovery requests are still outstanding from the defendants, and what is due from our client?”
* “Summarize all document requests served by opposing counsel and whether we have produced responsive documents, based on correspondence and logs.”
* “Has opposing counsel complained about missing communications with Air Rover? If so, what exactly did they allege and when?”
* “List all meet-and-confer letters and summarize the main disputes (e.g., scope, burdensomeness, privilege).”
* “What documents show our client’s efforts to preserve evidence or implement a litigation hold?”

---

## 7. Damages / numbers / invoice questions

Where attorneys try to understand **money and exposure** from documents:

* “Based on invoices and related documents, estimate the total amount billed to **ASSURED Components, LLC** in 2021.”
* “List all invoices tied to purchase order **SEA201113A**, including invoice numbers, dates, and amounts.”
* “Summarize all references to ‘chargebacks’, ‘refunds’, or ‘credits’ in the Airtech–Air Rover relationship.”
* “Identify any internal emails where our client discusses potential financial exposure or settlement ranges.”
* “From the documents, what amounts has Air Rover claimed as unpaid or overdue?”

---

## 8. Legal issue / argument-shaping questions (doc-grounded)

Where the attorney wants **arguments based only on the firm’s docs**:

* “Using only the case documents, what evidence supports our argument that the product conformed to specifications?”
* “Identify documents that support the position that Air Rover, not our client, was responsible for final installation or configuration.”
* “What documents could we use to argue that the defendants were on notice of defects before January 2022?”
* “Give me a bullet-point list of facts, with document citations, supporting a statute of limitations defense.”
* “Summarize all statements made by Air Rover regarding the cause of the alleged failures.”

---

## 9. Procedural posture / filings tracking

Good for mapping pleadings, motions, orders:

* “List all motions filed in this case so far (e.g., to dismiss, to compel, for summary judgment) and briefly describe the court’s rulings.”
* “What deadlines are mentioned in the scheduling orders (discovery cutoff, expert reports, dispositive motions)?”
* “Find any orders where the court addresses discovery misconduct or sanctions.”
* “Summarize the key holdings from the court’s order dated **[specific date]** based on the order document.”

---

## 10. QA / sanity checks the attorney would actually ask the tool

These are **meta-questions** about the document set itself:

* “Are there any contradictions between our client’s internal emails and their sworn testimony about why they stopped working with Air Rover?”
* “Do any documents show different versions of the same contract? If so, what changed between versions?”
* “Identify any documents where the product name, model number, or quantities appear to be inconsistent for the same transaction.”
* “Are there duplicate or near-duplicate invoices for the same order? List them with invoice numbers and dates.”

