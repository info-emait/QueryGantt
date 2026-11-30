define([
    "module",
    "require",
    "polyfills",
    "knockout",
    "bindings",
    "sdk",
    "xlsx",
    "dom-to-image",
    "api/index",
    "api/WorkItemTracking/index",
    "services/data",
    "services/icon",
    "my/templates/gantt",
    "my/components/legend",
    "my/components/timeline",
    "my/components/spinner",
    "my/components/message",
    "my/components/filter",
    "my/components/zerodata"
], function (module, require, polyfills, ko, bindings, sdk, xlsx, domtoimage, api, witApi, dataService, iconService, ganttTemplate) {
    //#region [ Fields ]

    const global = (function () { return this; })();
    const doc = global.document;
    const cnf = module.config();
    let initPromise = null;

    //#endregion


    //#region [ Constructors ]
    
    /**
     * Constructor.
     * 
     * @param {object} args Arguments.
     */
    const Model = function (args) {
        console.debug("QueryGanttTabApp()");

        this.version = args.version;
        this.user = args.user;
        this.project = args.project;
        this.query = args.query;

        this.token = null;
        this.path = null;

        this.zero = ko.observable(null);

        this.showFields = ko.observableArray(Array.isArray(args.showFields) ? args.showFields : ["duration"]).extend({ rateLimit: { timeout: 1000, method: "notifyWhenChangesStop" } });

        this.isLoading = ko.observable(true).extend({ rateLimit: { timeout: 100, method: "notifyWhenChangesStop" } });
        this.types = ko.observableArray([]);
        this.typesOther = ko.observableArray([]);
        this.icons = ko.observable({});
        this.sortColumns = ko.observableArray([]);
        this.witIds = ko.observableArray([]);
        this.relations = ko.observableArray([]);
        this.wits = ko.observableArray([]);
        this.current = ko.observable(null);
        this.currentId = ko.observable(null);
        
        this.states = ko.computed(this._getStates, this);
        this.priorities = ko.observableArray(args.priorities);
        this.fields = ko.observableArray(args.fields);
        this.iterations = ko.observable({});

        this.assigneesFilter = ko.observableArray();
        this.statesFilter = ko.observableArray();
        this.tagsFilter = ko.observableArray();
        this.areasFilter = ko.observableArray();
        this.parentsFilter = ko.observableArray();
        this.prioritiesFilter = ko.observableArray(["1 - Must have", "2 - Should have", "3 - Could have", "4 - Won't have"]);

        this.filterPrimary = ko.observable({});
        this.filter = ko.observable({});
        this.filteredPrimaryWits = ko.computed(this._getFilteredPrimaryWits, this);
        this.filteredWits = ko.computed(this._getFilteredWits, this);

        this.isTotalEffortVisible = ko.computed(() => this.showFields().includes("effort"));  
        this.isTotalRemainingWorkVisible = ko.computed(() => this.showFields().includes("remainingWork") || this.showFields().includes("workProgress"));
        this.isTotalCompletedWorkVisible = ko.computed(() => this.showFields().includes("completedWork") || this.showFields().includes("workProgress"));

        this.queryType = ko.observable("");

        this.message = ko.observable("");

        this._timeline_expandAction = ko.observable();
        this._timeline_collapseAction = ko.observable();
        this._timeline_moveLeftAction = ko.observable();
        this._timeline_moveRightAction = ko.observable();
        this._timeline_zoomOutAction = ko.observable();
        this._timeline_zoomInAction = ko.observable();
        this._timeline_zoomResetAction = ko.observable();
        this._timeline_focusAction = ko.observable();
        this._timeline_closeAction = ko.observable();
        this._timeline_refreshAction = ko.observable();
        this._timeline_updateAction = ko.observable();

        this.updateQueryString = ko.computed(this._updateQueryString, this).extend({ deferred: true });

        this.getAssigneesFilter = ko.computed(this._getAssigneesFilter, this);
        this.getStatesFilter = ko.computed(this._getStatesFilter, this);
        this.getTagsFilter = ko.computed(this._getTagsFilter, this);
        this.getAreasFilter = ko.computed(this._getAreasFilter, this);
        this.getParentsFilter = ko.computed(this._getParentsFilter, this);
        this.showDetail = ko.computed(this._showDetail, this);

        this.popupId = ko.observable(null);
        this.popupTop = ko.observable("-9999px");
        this.popupLeft = ko.observable("-9999px");
    };

    //#endregion


    //#region [ Methods : Public ]

    /**
     * Initialize the application.
     * 
     * @param {string} asOf Specifies a historical query by indicating a date for when the filter is to be applied.
     */
    Model.prototype.init = function (asOf = null) {
        if (initPromise) {
            return initPromise;
        }

        const client = api.getClient(witApi.WorkItemTrackingRestClient);
        let queryAsOf = null;

        initPromise = client._options.rootPath.then((path) => {
                this.path = path;
                return sdk.getAccessToken();
            })
            .then((token) => {
                this.token = token;
                return fetch(this.path + this.project.name + "/_apis/wit/workItemTypes", this._getFetchParams())
                    .then((response) => response.ok ? response.json() : null);
            })
            .then((types) => {
                this.types(types.value);
                
                // https://learn.microsoft.com/en-us/azure/devops/boards/queries/wiql-syntax?view=azure-devops
                // MODE (Recursive): Use for Tree queries ([System.Links.LinkType] = 'System.LinkTypes.Hierarchy-Forward').
                // Link type must be Tree topology and forward direction. Returns WorkItemLinkInfo records for all work items
                // that satisfy the source, recursively for target. ORDER BY and ASOF aren't compatible with tree queries.
                return client.queryByWiql({ query: (asOf !== null) && (this.query.wiql.toLowerCase().indexOf("mode (recursive)") === -1) ? `${this.query.wiql} ASOF '${asOf}'` : this.query.wiql }, this.project.id);
            })
            .then((data) => {
                this.sortColumns(data.sortColumns || []);
                this.queryType(data.queryType === 1 ? "flat" : data.queryType === 2 ? "tree" : "onehop");
                queryAsOf = data.asOf || null;

                // Query type "flat"
                if (data.queryType === 1) {
                    this.witIds(data.workItems.map((wit)  => wit.id));
                    return;
                }

                // Query type "tree", "oneHop"
                if((data.queryType === 2) || (data.queryType === 3)) {
                    this.relations(data.workItemRelations || []);
                    this.witIds(this.relations().map((wit) => wit.target.id));
                }
            })
            .then(() => {
                var ids = this.witIds();

                if (!ids.length) {
                    return Promise.resolve([]);
                }

                // Split request into chunks
                var xhrs = [];
                var i;
                var j;
                var chunk = 200;
                for (i = 0, j = ids.length; i < j; i += chunk) {
                    xhrs.push(client.getWorkItems(ids.slice(i, i + chunk), this.project.id, null, queryAsOf, "all"));
                }

                // Load work items
                return Promise.all(xhrs).then((chunks) => Array.prototype.concat.apply([], chunks));
            })
            .then((wits) => {
                var relations = this.relations();
                var results = [];
                
                // Normalize results
                wits.forEach((wit) => {
                    const w = {
                        id: wit.fields["System.Id"],
                        parentId: wit.fields["System.Parent"] || null,
                        rev: wit.fields["System.Rev"],
                        project: wit.fields["System.TeamProject"],
                        url: wit.url,
                        type: wit.fields["System.WorkItemType"],
                        title: wit.fields["System.Title"],
                        description: wit.fields["System.Description"],
                        state: wit.fields["System.State"],
                        priority: wit.fields["Microsoft.VSTS.Common.Priority"],
                        areaPath: wit.fields["System.AreaPath"],
                        nodeName: wit.fields["System.NodeName"],
                        iterationPath: wit.fields["System.IterationPath"],
                        createdBy: wit.fields["System.CreatedBy"].displayName,
                        changedBy: wit.fields["System.ChangedBy"].displayName,
                        assignedTo: (wit.fields["System.AssignedTo"] || {}).displayName || wit.fields["System.AssignedTo"] || "",
                        createdDate: wit.fields["System.CreatedDate"],
                        changedDate: wit.fields["System.ChangedDate"],
                        startDate: wit.fields["Microsoft.VSTS.Scheduling.StartDate"],
                        targetDate: wit.fields["Microsoft.VSTS.Scheduling.TargetDate"],
                        iterationStartDate: null,
                        iterationTargetDate: null,
                        completedWork: (wit.fields["Microsoft.VSTS.Scheduling.CompletedWork"] || null),
                        remainingWork: (wit.fields["Microsoft.VSTS.Scheduling.RemainingWork"] || null),
                        effort: (wit.fields["Microsoft.VSTS.Scheduling.Effort"] || null),
                        tags: (wit.fields["System.Tags"] || "").split("; ").filter((t) => (t || "").length),
                        attachments: (wit.relations || []).filter((a) => a.rel === "AttachedFile"),
                        dependencies: (wit.relations || []).filter((a) => (a.rel === "System.LinkTypes.Dependency-Forward") && ((a.attributes || {}).name === "Successor")).map((r) => parseInt(r.url.split("/").pop()))
                    };

                    // If there is the same item more than once in the result tree
                    this._getPaths(relations, wit.id).forEach((p, idx) => {
                        const o = JSON.parse(JSON.stringify(w));

                        o.createdDate = new Date(o.createdDate);
                        o.changedDate = new Date(o.changedDate);
                        o.startDate = new Date(o.startDate);
                        o.targetDate = new Date(o.targetDate);
                        o.path = (p instanceof Array) ? p[0] : p;
                        o.level = o.path.split("/").length;
                        o.parent = o.path.replace(new RegExp("\/?" + o.id, "g"),"");
                        o.id = (idx > 0) ? o.id + "_" + idx : o.id;
                        o.startDate = ((o.startDate + "") === "Invalid Date") ? null : o.startDate;
                        o.targetDate = ((o.targetDate + "") === "Invalid Date") ? null : o.targetDate;

                        results.push(o);
                    });
                });

                return results;
            })
            .then((wits) => {
                // Get unique project names except the current one
                let projects = [...new Set(wits.map((w) => w.project).filter((p) => p !== this.project.name))];

                // If the query is done across multiple projects we need to download types for these projects as well
                if (projects.length) {
                    let xhrs = projects.map((p) => fetch(this.path + p + "/_apis/wit/workItemTypes", this._getFetchParams())
                        .then((response) => response.ok ? response.json() : null));
                    return Promise.all(xhrs).then((projectTypes) => {
                        this.typesOther(projectTypes.map((p,i) => ({ project: projects[i], types: p.value})));
                        return this._markCompletedWits(wits);
                    });
                }

                // If there are not any other projects in the query we can display the items
                return this._markCompletedWits(wits);
            })
            .then((wits) => {
                // Get unique parent ids
                let parentIds = [...new Set(wits.map((w) => w.parentId).filter((p) => p))];
                if (!parentIds.length) {
                    return wits;
                }

                // Split request into chunks
                var xhrs = [];
                var i;
                var j;
                var chunk = 200;
                for (i = 0, j = parentIds.length; i < j; i += chunk) {
                    xhrs.push(client.getWorkItems(parentIds.slice(i, i + chunk), this.project.id, null, queryAsOf, "all"));
                }

                // Load parent and map ids to titles
                return Promise.all(xhrs)
                    .then((chunks) => Array.prototype.concat.apply([], chunks))
                    .then((parents) => {
                        let parentIdTitleMap = {};
                        parents.forEach((p) => parentIdTitleMap[p.id] = p.fields["System.Title"]);
                        wits.forEach((w) => w.parentTitle = parentIdTitleMap[w.parentId] || "");
                        return wits;
                    });
            })
            .then((wits) => {
                let icons = this.types().map((t) => t.icon.url);
                let other = this.typesOther() || [];
                if (other.length) {
                    other.forEach((o) => icons = icons.concat(o.types.map((t) => t.icon.url)));
                }
                icons = [...new Set(icons)];

                let xhr = icons.map((url) => iconService.fetch(url));
                return Promise.all(xhr).then((response) => {
                    let tmp = {};
                    response.forEach((svg, index) => tmp[icons[index]] = svg);
                    this.icons(tmp);
                    return wits;
                });
            })
            .then((wits) => {
                // Get all iterations for all projects
                Promise
                    .all([...new Set(wits.map((w) => w.project))].map((p) => client.getClassificationNode(p, 1 /*1 == Iterations*/, undefined, 10)))
                    .then((response) => {
                        const iterations = {};
                        response.forEach((it) => this._flattenIterations(it, iterations));
                        this.iterations(iterations);
                        
                        const childrenMap = new Map();
                        wits.forEach((wit) => {
                            wit.iterationStartDate = iterations[wit.iterationPath]?.startDate
                                ? new Date(
                                    iterations[wit.iterationPath].startDate.getFullYear(),
                                    iterations[wit.iterationPath].startDate.getMonth(),
                                    iterations[wit.iterationPath].startDate.getDate()
                                )
                                : null;
                            wit.iterationTargetDate = iterations[wit.iterationPath]?.finishDate
                                ? new Date(
                                    iterations[wit.iterationPath].finishDate.getFullYear(),
                                    iterations[wit.iterationPath].finishDate.getMonth(),
                                    iterations[wit.iterationPath].finishDate.getDate()
                                )
                                : null;

                            if (!childrenMap.has(wit.parentId)) {
                                childrenMap.set(wit.parentId, []);
                            }
                            childrenMap.get(wit.parentId).push(wit);
                        });

                        function calculate(item) {
                            const children = childrenMap.get(item.id) || [];

                            let totalEffort = 0;
                            let totalRemainingWork = 0;
                            let totalCompletedWork = 0;

                            children.forEach((child) => {
                                calculate(child);

                                totalEffort += child.effort ?? 0;
                                totalEffort += child.totalEffort ?? 0;

                                totalRemainingWork += child.remainingWork ?? 0;
                                totalRemainingWork += child.totalRemainingWork ?? 0;

                                totalCompletedWork += child.completedWork ?? 0;
                                totalCompletedWork += child.totalCompletedWork ?? 0;
                            });

                            if (children.length > 0) {
                                item.totalEffort = totalEffort;
                                item.totalRemainingWork = totalRemainingWork;
                                item.totalCompletedWork = totalCompletedWork;
                            }

                            return item;
                        }

                        wits
                            .filter((item) => !item.parent)
                            .forEach((root) => calculate(root));

                        this.wits(wits);
                    });
            });

        return initPromise;
    };


    /**
     * Opens URL in the new window.
     * 
     * @param {string} url Url address.
     */
    Model.prototype.openNewWindow = function (url) {
        sdk.getService(api.CommonServiceIds.HostNavigationService)
            .then((service) => service.openNewWindow(url));
    };


    /**
     * Shows or hide popup.
     * 
     * @param {object} component Component instance.
     * @param {object} e Event arguments.
     */
    Model.prototype.popup = function (component, e = {}) {
        const lastPopupId = this.popupId(); 
        if (this.popupId() != null) {
            this.popupId(null);
            this.popupTop("-9999px");
            this.popupLeft("-9999px");
        }

        const target = e.target;
        if (!target || typeof(target.getAttribute) !== "function") {
            return;
        }

        const popupId = target.getAttribute("data-popup-id") || "";
        const popup = doc.getElementById(popupId);
        if (!popupId.length || !popup) {
            return;
        }

        if (popupId === lastPopupId) {
            return;
        }

        this.popupId(popupId);
        setTimeout(() => {
            const element = target.parentElement || target.parentNode;

            let top = Math.floor(target.getBoundingClientRect().top + doc.body.scrollTop)
                - Math.floor(element.getBoundingClientRect().top + doc.body.scrollTop)
                + Math.floor(target.getBoundingClientRect().height);
            let left = Math.floor(target.getBoundingClientRect().left + doc.body.scrollLeft)
                - Math.floor(element.getBoundingClientRect().left + doc.body.scrollLeft)
                + Math.floor(target.getBoundingClientRect().width)
                - Math.floor(popup.getBoundingClientRect().width);

            this.popupTop(top + "px");
            this.popupLeft(left + "px");
        }, 1);
    };
    

    /**
     * Updates the work item.
     * 
     * @param {object} record The item being manipulated.
     */
    Model.prototype.updateWit = function (record) {
        const patch = [];

        // Start date
        const obj1 = {
            "op": record.start ? "replace" : "remove",
            "path": "/fields/Microsoft.VSTS.Scheduling.StartDate"
        };
        if (record.start) {
            obj1["value"] = record.start.toISOString();
        }

        // Target date
        const obj2 = {
            "op": record.end ? "replace" : "remove",
            "path": "/fields/Microsoft.VSTS.Scheduling.TargetDate"
        };
        if (record.end) {
            let end = new Date(record.end.getTime());
            end.setDate(end.getDate() - 1);
            obj2["value"] = end.toISOString();
        }

        // Milestone
        if (record.start && record.end && (record.start.getTime() === record.end.getTime())) {
            delete obj1["value"];
            obj1["op"] = "remove";
            obj2["value"] = record.end.toISOString();
        }

        // State
        const obj3 = {
            "op": "replace",
            "path": "/fields/System.State",
            "value": record.state
        };

        patch.push(obj1);
        patch.push(obj2);

        if (record.state) {
            patch.push(obj3);
        }

        const client = api.getClient(witApi.WorkItemTrackingRestClient);
        const id = record.id;

        return client
            .updateWorkItem(patch, id, false, false)
            .then(() => record)
            .catch((error) => {
                this.message(`Unable to update wor item #${id}.`);
                console.warn(`App : updateWit() : Unable to update wor item #${id}.`);
                console.warn(error);
                return null;
            });
    };


    /**
     * Downloads the timeline as an mermaid gantt.
     */
    Model.prototype.downloadMermaidGantt = function () {
        const data = [
            "gantt",
            `    title ${this.query.name}`,
            "    dateFormat YYYY-MM-DD"
        ];
        const today = new Date();
        const tomorrow = new Date(today);
        tomorrow.setDate(tomorrow.getDate() + 1);

        function formatDate(date) {
            const year = date.getFullYear();
            const month = String(date.getMonth() + 1).padStart(2, "0");
            const day = String(date.getDate()).padStart(2, "0");

            return `${year}-${month}-${day}`;
        }

        const typesOther = this.typesOther();
        const types = this.types();

        this.filteredWits().forEach((wit) => {
            const type = ((typesOther.find((to) => to.project === wit.project) || {}).types || types).find((t) => t.name === wit.type) || {};
            const state = type.states.find((s) => s.name === wit.state) || {};
            data.push(`        ${wit.title.replace(/\r?\n/g, ' ')} :${wit.priority === 1 ? "crit, " : ""}${state.category === "InProgress" ? "active, " : ""}${state.category === "Completed" ? "done, " : ""}wit${wit.id}, ${formatDate(wit.startDate || wit.iterationStartDate || today)}, ${formatDate(wit.targetDate || wit.iterationTargetDate || tomorrow)}`);
        });

        const blob = new Blob([data.join("\n")], { type: "text/plain" });
        api
            .getClient(witApi.WorkItemTrackingRestClient)
            .createAttachment(blob, this.project.id, `${this.query.name}_gantt_${(new Date()).toISOString().split(".").shift().replace(/(-|:)/gi,"")}.mmd`)
            .then((response) => sdk.getService(api.CommonServiceIds.HostNavigationService).then((service) => service.openNewWindow(response.url)))
            .catch(error => {
                this.message("Unable to download the Gantt chart as an mermaid gantt.");
                console.warn(`App : downloadMermaidGantt() : Unable to download the Gantt chart as an mermaid gantt.`);
                console.warn(error);
            });
    };


    /**
     * Downloads the timeline as an mermaid kanban.
     */
    Model.prototype.downloadMermaidKanban = function () {
        const data = [
            "kanban"
        ];
        
        const grouped = this.filteredWits().reduce((acc, obj) => {
            const key = obj.state;

            if (!acc[key]) {
                acc[key] = [];
            }

            acc[key].push(obj);

            return acc;
        }, {});

        const stateOrder = this.states().flatMap((item) => item.name.split(",").map(name => name.trim()));
        const sortedEntries = Object.entries(grouped).sort(([stateA], [stateB]) => {
            const indexA = stateOrder.indexOf(stateA);
            const indexB = stateOrder.indexOf(stateB);

            return (indexA === -1 ? Infinity : indexA) - (indexB === -1 ? Infinity : indexB);
        });

        sortedEntries.forEach(([state, items]) => {
            data.push(`    [${state}]`);
            items.forEach(item => {
                data.push(`        wit${item.id}[${item.title.replace(/[()]/g, "")}]@{ ticket: ${item.id}, assigned: '${(item.assignedTo || "").length ? "<br>" + item.assignedTo : ""}', priority: ${item.priority === 1 ? "Very High" : item.priority === 2 ? "High" : item.priority === 3 ? "Low" : "Very Low" } }`);
            });
        });

        const blob = new Blob([data.join("\n")], { type: "text/plain" });
        api
            .getClient(witApi.WorkItemTrackingRestClient)
            .createAttachment(blob, this.project.id, `${this.query.name}_kanban_${(new Date()).toISOString().split(".").shift().replace(/(-|:)/gi,"")}.mmd`)
            .then((response) => sdk.getService(api.CommonServiceIds.HostNavigationService).then((service) => service.openNewWindow(response.url)))
            .catch(error => {
                this.message("Unable to download the Gantt chart as an mermaid kanban.");
                console.warn(`App : downloadMermaidGantt() : Unable to download the Gantt chart as an mermaid kanban.`);
                console.warn(error);
            });
    };


    /**
     * Downloads the timeline as an png image.
     */
    Model.prototype.downloadImage = function () {
        global.domtoimage
            .toBlob(doc.querySelector(".my-timeline"), { 
                filter: (node) => {
                    if (typeof(node.hasAttribute) !== "function") {
                        return true;
                    }
                    return !node.hasAttribute("data-noexport");
                },
                bgcolor: global.getComputedStyle(doc.body).getPropertyValue("--background-color")
            })
            .then((blob) => api.getClient(witApi.WorkItemTrackingRestClient).createAttachment(blob, this.project.id, `${this.query.name}_${(new Date()).toISOString().split(".").shift().replace(/(-|:)/gi,"")}.png`))
            .then((response) => sdk.getService(api.CommonServiceIds.HostNavigationService).then((service) => service.openNewWindow(response.url)))
            .catch(error => {
                this.message("Unable to download the Gantt chart as an image.");
                console.warn(`App : downloadImage() : Unable to download the Gantt chart as an image.`);
                console.warn(error);
            });
    };


    /**
     * Downloads the timeline.
     */
    Model.prototype.download = function () {
        ganttTemplate.fetch()
            .then((response) => response.ok ? response.arrayBuffer() : null)
            .then((blob) => xlsx.fromDataAsync(blob))
            .then((workbook) => {
                // Get the right sheet
                let sheet = workbook.sheet("GANTT");

                // Set output data
                this.wits().forEach((wit, i) => {
                    sheet.cell(`B${i + 8}`).value(wit.id);
                    sheet.cell(`C${i + 8}`).value(wit.level);
                    sheet.cell(`D${i + 8}`).value(wit.type);
                    sheet.cell(`E${i + 8}`).value(wit.title);
                    sheet.cell(`G${i + 8}`).value(wit.assignedTo);
                    sheet.cell(`H${i + 8}`).value(wit.state);
                    sheet.cell(`I${i + 8}`).value(wit.tags.join(";"));
                    sheet.cell(`J${i + 8}`).value(wit.startDate || wit.iterationStartDate || wit.targetDate);
                    sheet.cell(`K${i + 8}`).value(wit.targetDate || wit.iterationTargetDate);
                    sheet.cell(`M${i + 8}`).value(Number.isFinite(wit.effort) ? wit.effort : "");
                    sheet.cell(`N${i + 8}`).value(Number.isFinite(wit.remainingWork) ? wit.remainingWork : "");
                    sheet.cell(`O${i + 8}`).value(Number.isFinite(wit.completedWork) ? wit.completedWork : "");
                    sheet.cell(`P${i + 8}`).value(wit.nodeName);
                });
                
                return workbook.outputAsync();
            })
            .then((blob) => api.getClient(witApi.WorkItemTrackingRestClient).createAttachment(blob, this.project.id, `${this.query.name}_${(new Date()).toISOString().split(".").shift().replace(/(-|:)/gi,"")}.xlsx`))
            .then((response) => sdk.getService(api.CommonServiceIds.HostNavigationService).then((service) => service.navigate(response.url)));
    };


    /**
     * Performs an action.
     * 
     * @param {string} name Name of the observable which holds the action.
     */
    Model.prototype.action = function (name) {
        const action = ko.isObservable(this[name]) && this[name]();
        if (typeof (action) !== "function") {
            console.warn(`App : action() : Action ${name} is not defined.`);
            return;
        }

        action();
    };


    /**
     * Expand all.
     */
    Model.prototype.expand = function () {
        this.action("_timeline_expandAction");
    };


    /**
     * Collapse all.
     */
    Model.prototype.collapse = function () {
        this.action("_timeline_collapseAction");
    };


    /**
     * Moves the timeline to the left.
     */
    Model.prototype.moveLeft = function () {
        this.action("_timeline_moveLeftAction");
    };


    /**
     * Moves the timeline to the left.
     */
    Model.prototype.moveRight = function () {
        this.action("_timeline_moveRightAction");
    };


    /**
     * Zooms out the timeline.
     */
    Model.prototype.zoomOut = function () {
        this.action("_timeline_zoomOutAction");
    };


    /**
     * Zooms in the timeline.
     */
    Model.prototype.zoomIn = function () {
        this.action("_timeline_zoomInAction");
    };


    /**
     * Resets the timeline's zoom.
     */
    Model.prototype.zoomReset = function () {
        this.action("_timeline_zoomResetAction");
    };


    /**
     * Updates the timeline record.
     * 
     * @param {number} id Record id. 
     * @param {object} data Data to update.
     */
    Model.prototype.updateRecord = function(id, data) {
        const action = this._timeline_updateAction();
        if (typeof (action) !== "function") {
            return;
        }

        action(id, data);
    };


    /**
     * Zooms the current timeline's selection.
     */
    Model.prototype.focus = function () {
        this.action("_timeline_focusAction");
        
        let wit = this.current();
        if (!wit) {
            return;
        }

        let target = doc.querySelector(`[data-id='${wit.id}']`);
        if (!target || !target.scrollIntoView) {
            return;
        }
        
        target.scrollIntoView({ behavior: "smooth", block: "start", inline: "nearest" });
    };
    
    
    /**
     * Closes the selection.
     */
    Model.prototype.close = function () {
        this.action("_timeline_closeAction");
    };
    
    
    /**
     * Reloads the data.
     */
    Model.prototype.refresh = function () {
        initPromise = null;
        
        this.isLoading(true);
        this.action("_timeline_refreshAction");
        this.current(null);
        this.currentId(null);
        this.wits([]);
        this.relations([]);
        this.witIds([]);
        this.sortColumns([]);
        this.types([]);

        this.init().then(() => this.isLoading(false));
    };


    /**
     * Opens settings panel.
     */
    Model.prototype.openSettings = function () {
        const fields = this.fields();
        const fieldsValue = this.showFields();

        sdk.getService(api.CommonServiceIds.HostPageLayoutService).then((host) => {
            host.openPanel(`${sdk.getExtensionContext().id}.#{Extension.Id}#-configuration`, {
                title: "Gantt Configuration",
                lightDismiss: false,
                configuration: {
                    fields,
                    fieldsValue
                },
                onClose: (result = {}) => {
                    if (Array.isArray(result.fieldsValue)) {
                        this.showFields(result.fieldsValue);
                    }
                }
            });
        });
    };


    /**
     * Edits the selected work item.
     */
    Model.prototype.edit = function () {
        let wit = this.current();

        if (!wit) {
            return;
        }

        this.openNewWindow(wit.url.replace('/_apis/wit/workItems/', '/_workitems/edit/'));
    };


    /**
     * Dispose.
     */
    Model.prototype.dispose = function () {
        console.log("~QueryGanttTabApp()");

        this.states.dispose();
        this.filteredPrimaryWits.dispose();
        this.filteredWits.dispose();
        this.updateQueryString.dispose();
        this.getAssigneesFilter.dispose();
        this.getStatesFilter.dispose();
        this.getTagsFilter.dispose();
        this.getAreasFilter.dispose();
        this.getParentsFilter.dispose();
        this.showDetail.dispose();
        this.isTotalEffortVisible.dispose();
        this.isTotalRemainingWorkVisible.dispose();
        this.isTotalCompletedWorkVisible.dispose();
    };

    //#endregion


    //#region [ Methods : Private ]

    /**
     * Returns params for fetch calls.
     */
    Model.prototype._getFetchParams = function () {
        return {
            method: "GET",
            headers: {
                "Authorization": "Bearer " + this.token
            }
        };
    };


    /**
     * Gets states for the legend.
     */
    Model.prototype._getStates = function () {
        var types = this.types();
        var typesOther = this.typesOther();
        
        if(!types.length) {
            return [];
        }
        
        let states = [];
        typesOther.reduce((a, b) => b.types.concat(a), types).forEach((t) => {
            if (!states.length) {
                states = JSON.parse(JSON.stringify(t.states));
                return;
            }

            t.states.forEach((s) => {
                let state = states.find((x) => x.color === s.color);

                if (!state) {
                    states.push(JSON.parse(JSON.stringify(s)));
                    return;
                }

                state.name = [...new Set(state.name.split(", ").concat([s.name]))].join(", ");
            });
        });

        return states;
    };


    /**
     * Gets list of assignees.
     */
    Model.prototype._getAssigneesFilter = function () {
        const wits = this.wits();

        if (!wits.length) {
            this.assigneesFilter([]);
            return;
        }
        
        this.assigneesFilter([...new Set(wits.filter((w) => (w.assignedTo || "").length).map((w) => w.assignedTo))].sort());
    };


    /**
     * Gets list of states.
     */
    Model.prototype._getStatesFilter = function () {
        const wits = this.wits();

        if (!wits.length) {
            this.statesFilter([]);
            return;
        }
        
        this.statesFilter([...new Set(wits.map((w) => w.state))].sort());
    };


    /**
     * Gets list of tags.
     */
    Model.prototype._getTagsFilter = function () {
        const wits = this.wits();

        if (!wits.length) {
            this.tagsFilter([]);
            return;
        }
        
        this.tagsFilter([...new Set(wits.map((w) => w.tags.filter((t) => t.length)).filter((a) => a.length).flat(1))].sort());
    };


    /**
     * Gets list of areas.
     */
    Model.prototype._getAreasFilter = function () {
        const wits = this.wits();

        if (!wits.length) {
            this.areasFilter([]);
            return;
        }
        
        this.areasFilter([...new Set(wits.map((w) => w.nodeName))].sort());
    };


    /**
     * Gets list of parents.
     */
    Model.prototype._getParentsFilter = function () {
        const wits = this.wits();

        if (!wits.length) {
            this.parentsFilter([]);
            return;
        }
        
        this.parentsFilter([...new Set(wits.map((w) => w.parentTitle))].sort());
    };


    /**
     * Shows detail of the currently selected work item.
     */
    Model.prototype._showDetail = function() {
        const current = this.current();
        const currentId = this.currentId();
        const iterations = this.iterations();
        // const types = this.types();
        // const typesOther = this.typesOther();

        if (ko.computedContext.isInitial() || !current || !currentId) {
            return;
        }

        const isMarker = (wit) => {
            return !wit.fields["Microsoft.VSTS.Scheduling.StartDate"] && wit.fields["Microsoft.VSTS.Scheduling.TargetDate"];
        };

        sdk.getService(witApi.WorkItemTrackingServiceIds.WorkItemFormNavigationService)
            .then((svc) => svc.openWorkItem(currentId, false))
            .then((wit) => {
                const now = new Date();
                const iterationStartDate = iterations[wit.fields["System.IterationPath"]]?.startDate
                                ? new Date(
                                    iterations[wit.fields["System.IterationPath"]].startDate.getFullYear(),
                                    iterations[wit.fields["System.IterationPath"]].startDate.getMonth(),
                                    iterations[wit.fields["System.IterationPath"]].startDate.getDate()
                                )
                                : null;
                const iterationTargetDate = iterations[wit.fields["System.IterationPath"]]?.finishDate
                        ? new Date(
                            iterations[wit.fields["System.IterationPath"]].finishDate.getFullYear(),
                            iterations[wit.fields["System.IterationPath"]].finishDate.getMonth(),
                            iterations[wit.fields["System.IterationPath"]].finishDate.getDate()
                        )
                        : null;
                const start = isMarker(wit)
                        ? wit.fields["Microsoft.VSTS.Scheduling.TargetDate"] || now
                        : wit.fields["Microsoft.VSTS.Scheduling.StartDate"] || iterationStartDate || wit.fields["Microsoft.VSTS.Scheduling.TargetDate"] || now;
                const end = isMarker(wit) 
                    ? new Date((wit.fields["Microsoft.VSTS.Scheduling.TargetDate"] || now).getTime())
                    : new Date((wit.fields["Microsoft.VSTS.Scheduling.TargetDate"] || iterationTargetDate|| wit.fields["Microsoft.VSTS.Scheduling.StartDate"] || now).getTime());
                end.setDate(end.getDate() + 1);
                this.updateRecord(wit.id, { 
                    start,
                    end,
                    state: wit.fields["System.State"]
                 });
                this.currentId(null);
                this.refresh();
            });
        // sdk.getService(api.CommonServiceIds.HostPageLayoutService).then((host) => {
        //     host.openPanel(`${sdk.getExtensionContext().id}.#{Extension.Id}#-detail`, {
        //         title: `#${current.id}: ${current.title}`,
        //         lightDismiss: false,
        //         configuration: {
        //             item: current,
        //             id: currentId,
        //             updateWitCallback: this.updateWit.bind(this),
        //             updateRecordCallback: this.updateRecord.bind(this),
        //             types,
        //             typesOther
        //         },
        //         onClose: (result = {}) => {
        //             this.currentId(null);
        //         }
        //     });
        // });
    };


    /**
     * Formats the input asOf date.
     * 
     * @param {date} d Date to be formatted. 
     * @returns Date as string in the ISO 8601 format.
     */
    Model.prototype._formatAsOf = function(d) {
        const day = String(d.getDate()).padStart(2, "0");
        const month = String(d.getMonth() + 1).padStart(2, "0");
        const year = d.getFullYear();

        return `${year}-${month}-${day}T00:00:00.0000000`;
    };


    /**
     * Gets the work items filtered by the primary filter, which triggers the query api.
     */
    Model.prototype._getFilteredPrimaryWits = function() {
        const filter = this.filterPrimary();
        
        if (Array.isArray(filter.asOf) && (filter.asOf.length === 1) && (filter.asOf[0] instanceof Date)) {
            this.isLoading(true);
            this.init(`${this._formatAsOf(filter.asOf[0])}`).then(() => this.isLoading(false));
            return;
        }

        this.isLoading(true);
        this.init().then(() => this.isLoading(false));
    };

    
    /**
     * Gets the work items filtered by the quick filter.
     */
    Model.prototype._getFilteredWits = function () {
        const wits = this.wits();
        const filter = this.filter();
        const isLoading = this.isLoading();

        let items = wits;

        if (filter.keywords) {
            const id = Number(filter.keywords);
            if (Number.isInteger(id) && (filter.keywords !== "")) {
                items = items.filter((i) => i.id === id);
            }
            else {
                items = items.filter((i) => i.title.normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().includes(filter.keywords));
            }
        }

        if (Array.isArray(filter.assignees) && filter.assignees.length) {
            items = items.filter((i) => i.assignedTo && filter.assignees.includes(i.assignedTo));
        }

        if (Array.isArray(filter.states) && filter.states.length) {
            items = items.filter((i) => filter.states.includes(i.state));
        }

        if (Array.isArray(filter.tags) && filter.tags.length) {
            items = items.filter((i) => {
                const tags = i.tags.filter((a) => a.length);
                if (!tags.length) {
                    return false;
                }

                return tags.some((t) => filter.tags.includes(t));
            });
        }

        if (Array.isArray(filter.areas) && filter.areas.length) {
            items = items.filter((i) => filter.areas.includes(i.nodeName));
        }

        if (Array.isArray(filter.parents) && filter.parents.length) {
            items = items.filter((i) => filter.parents.includes(i.parentTitle));
        }

        if (Array.isArray(filter.priorities) && filter.priorities.length) {
            items = items.filter((i) => filter.priorities.includes(i.priority));
        }

        if (filter.period) {
            if (filter.period.from) {
                items = items.filter((i) => ((i.startDate instanceof Date) && i.startDate.getTime() >= filter.period.from.getTime())
                                        || ((i.iterationStartDate instanceof Date) && i.iterationStartDate.getTime() >= filter.period.from.getTime()));
            }
            if (filter.period.to) {
                const endOfDay = new Date(filter.period.to);
                endOfDay.setHours(23, 59, 59, 999);

                items = items.filter((i) => ((i.targetDate instanceof Date) && i.targetDate.getTime() <= endOfDay)
                                        || ((i.iterationTargetDate instanceof Date) && i.iterationTargetDate.getTime() <= endOfDay));
            }
        }
        
        this.zero((wits.length && !items.length) || (!wits.length && !isLoading)? { title: "No results match the query", text: "Please change the filtering criteria." } : null);

        return items;
    };
    

    /**
     * Gets the path of the work item.
     * 
     * @param {array} relations Array of relations between work items.
     * @param {number} id Id of the current work item. 
     */
    Model.prototype._getPaths = function (relations, id) {
        var itm = relations.filter((rel) => rel.target.id === id);

        if (!itm.length || ((itm.length === 1) && !itm[0].source)) {
            return [id + ""];
        }

        return itm.filter((i) => i.source).map((i) => this._getPaths(relations, i.source.id).map((p) => p + "/" + id));
    };
    

    /**
     * Updates query string to the actual values.
     */
    Model.prototype._updateQueryString = function() {
        const showFields = this.showFields();
        
        if (ko.computedContext.isInitial()) {
            return;
        }

        sdk.getService(api.CommonServiceIds.HostNavigationService)
            .then((host) => Promise.all([
                host, 
                host.getQueryParams()
            ]))
            .then((response) => ({ 
                host: response[0], 
                state: response[1]
            }))
            .then(({ host, state }) => {
                state.showFields = showFields.join(",");
                host.setQueryParams(state);
            });
    };


    /**
     * Traverses the work items and marks the commpleted ones.
     *  
     * @param {array} wits List of work items. 
     */
    Model.prototype._markCompletedWits = function(wits) {
        var types = this.types();
        var typesOther = this.typesOther();
        
        // Mark completed work items
        wits.forEach((w) => {
            var type = ((typesOther.find((t) => t.project === w.project) || {}).types || types).find((t) => t.name === w.type);
            if (!type) {
                throw new Error("QueryGanttTabApp : Unable to find work item's type.");
            }

            var state = type.states.find((s) => s.name === w.state);
            if (!state) {
                console.warn(`QueryGanttTabApp : _markCompletedWits() : Unable to find work item's state '${w.state}' for work item  #${w.id}.`);
                return;
            }

            w.isCompleted = state.category === "Completed";
        });

        // Get count of completed work items
        wits.forEach((w) => {
            let children = wits.filter((x) => x.parent === w.path);
            w.childCount = children.length;
            w.childCompletedCount = children.filter((x) => x.isCompleted).length;
        });

        return wits;
    };


    /**
     * Makes flat array of all iterations.
     * 
     * @param {object} node Current node.
     * @param {Array} result Result array.
     * @param {string} parentPath Parent iteration path.
     */
    Model.prototype._flattenIterations = function(node, result = {}, parentPath = "") {
        if (!node) {
            return result;
        }

        const path = parentPath ? `${parentPath}\\${node.name}` : node.name;

        if (node.structureType === 1) {
            result[path] = {
                id: node.id,
                name: node.name,
                path: path,
                startDate: node.attributes?.startDate || null,
                finishDate: node.attributes?.finishDate || null
            };
        }

        if (!node.hasChildren) {
            return result;
        }

        node.children.forEach((child) => this._flattenIterations(child, result, path));

        return result;
    };

    //#endregion


    //#region [ Methods ]

    /**
     * Fires function when DOM is ready.
     *
     * @param {function} fn Function.
     */
    let ready = function (fn) {
        if (doc.attachEvent ? (doc.readyState === "complete") : (doc.readyState !== "loading")) {
            fn();
        }
        else {
            doc.addEventListener("DOMContentLoaded", fn);
        }
    };

    //#endregion


    //#region [ Start ]

    ready(function () {
        sdk.init({                        
            loaded: false,
            applyTheme: true
        });

        sdk.ready()
            .then(() => Promise.all([
                sdk.getService(api.CommonServiceIds.ProjectPageService),
                sdk.getService(api.CommonServiceIds.HostNavigationService),
                dataService.getManager()
            ]))
            .then((response) => ({ project: response[0], host: response[1], manager: response[2] }))
            .then(({ project, host, manager }) => Promise.all([
                project.getProject(),
                host.getQueryParams(),
                project.getProject().then((p) => manager.getValue(`gantt_${p.id}`, { scopeType: "User" }))
            ]))
            .then((response) => ({ project: response[0], state: response[1], settings: response[2] }))
            .then(({ project, state, settings }) => {
                let showFields = null;
                
                // Read some initial data from settings first
                if (settings) {
                    try {
                        const parsedSettings = JSON.parse(settings);
                        if (parsedSettings.showFields) {
                            showFields = parsedSettings.showFields;
                        }
                    } 
                    catch (error) {
                    }
                }

                // Read some initial data from query string
                if (state["showFields"]) {
                    showFields = state["showFields"].split(",").filter((f) => f.length > 0);
                }

                // Create application model
                const model = new Model({
                    version: cnf.version,
                    priorities: cnf.priorities,
                    fields: cnf.fields,
                    user: sdk.getUser().displayName,
                    project: project,
                    query: sdk.getConfiguration().query,
                    showFields
                });
                console.debug("QueryGanttTabApp : ready() : %o", model);
                
                // Register tab
                sdk.register("#{Extension.Id}#-tab", () => model);

                // Start application and init application
                ko.applyBindings(model, doc.body);
                sdk.notifyLoadSucceeded();
                model.init().then(() => {
                    model.isLoading(false);
                    console.debug("QueryGanttTabApp is running.");
                });
        });
    });

    //#endregion
});