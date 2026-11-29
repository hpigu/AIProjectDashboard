CREATE TABLE project_knowledge (
 id INTEGER PRIMARY KEY,
 project_id INTEGER NOT NULL REFERENCES project(id),
 kind TEXT NOT NULL CHECK(kind IN ('DECISION','CONVENTION','PITFALL','TROUBLESHOOTING')),
 title TEXT NOT NULL,
 content TEXT NOT NULL,
 tags TEXT NOT NULL DEFAULT '[]',
 search_terms TEXT NOT NULL,
 source_task_id INTEGER REFERENCES task(id),
 source_commit TEXT,
 created_by TEXT NOT NULL,
 created_at TIMESTAMP NOT NULL,
 revision INTEGER NOT NULL DEFAULT 1 CHECK(revision > 0),
 status TEXT NOT NULL DEFAULT 'DRAFT' CHECK(status IN ('DRAFT','ACTIVE','DEPRECATED'))
);
CREATE INDEX idx_project_knowledge_search ON project_knowledge(project_id,status,id DESC);
