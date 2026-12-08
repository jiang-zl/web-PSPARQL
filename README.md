# web-PSPARQL

web-PSPARQL is an open-source workbench for distributed SPARQL. It uses the **PSParQL HTTP-API** for loading graphs, configuring MPI, executing queries, and retrieving results. The web server serves the interface and forwards requests to the configured PSParQL endpoint. [Core project](https://github.com/jiang-zl/PSParQL) · [HTTP-API contract](https://github.com/jiang-zl/PSParQL/blob/master/HTTP-API/openapi.yaml)

## Start the workbench

Use Python 3.8 or later and a current browser. Run this command in the web-PSPARQL directory on a machine that can reach PSParQL. The upstream service needs the workspace operations introduced in HTTP API 3.1.

```bash
python3 serve.py --upstream http://127.0.0.1:8080
```

Open `http://127.0.0.1:5174/`. Set `--upstream` or `PSPARQL_API_URL` to use a LAN endpoint. To reach an API inside a container on a different host, use its published or forwarded port. The default workbench listener is local. Use `--host` and `--port` to choose its listening address and port. Keep access to the shared workbench within your deployment's access controls.

Existing databases appear in the selector when the engine is ready. For an upgrade, retain the PSParQL state directory and HDFS snapshot root so the engine can reopen published databases.

## Run the demo

1. Select **Import graph**. Choose an HDFS URI or upload the single small file [example.nt](examples/example.nt).
2. Choose a node count and thread count. Expand **Per-node thread settings** to override individual nodes. The coordinator is included in the count.
3. Start the import. After **Graph ready**, open the editor. Add [labels.rq](examples/labels.rq) and [topics.rq](examples/topics.rq) together using **Add files**, or type a query. Run a file from the query library. Each of these two example queries returns one match.
4. Review the result rows, match count, execution time and MPI configuration. Use the paging controls for larger results or download the full JSON. **History** reopens results from the latest 20 completed queries across all users of the API.

Use **Configure** on a ready database to apply new execution settings to its saved snapshot. **Pause** releases an idle MPI session and **Resume** reopens it. **Manage storage** lists imported graphs by last query and shows eligible snapshots you can remove. Pause keeps the snapshot. Removal frees the generated snapshot and preserves the original HDFS source. Keep your original local file if you plan to re-import a browser-uploaded graph.

The library includes LUBM Q1–Q7 and YAGO2 templates. Put custom LUBM templates named `LUBM_Q1.rq` through `LUBM_Q7.rq` in `~/datasets/lubmquery` on the web host, or pass `--lubm-queries DIRECTORY`. Batch-imported query files are saved by database in the current browser.

## Attribution

When using web-PSPARQL in a publication, credit both the web workbench and the PSParQL HTTP-API it uses. The SPARQL engine, MPI runtime and HDFS data loading are provided by [PSParQL](https://github.com/jiang-zl/PSParQL). The YAGO2 presets come from the PSParQL workload templates. This workbench is licensed under [Apache-2.0](LICENSE).
