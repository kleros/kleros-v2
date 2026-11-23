import { FakeJournal } from "./fakeJournal";
import { describeJournalContract } from "./journalContract";

describeJournalContract("FakeJournal", (now) => new FakeJournal(now));
