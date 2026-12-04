using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.Loader;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading.Tasks;
using System.Xml.Linq;
using Microsoft.Build.Locator;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.Classification;
using Microsoft.CodeAnalysis.Diagnostics;
using Microsoft.CodeAnalysis.MSBuild;
using Microsoft.CodeAnalysis.Text;

if (args.Contains("--solution-probe", StringComparer.OrdinalIgnoreCase))
    return await SolutionProbe.RunAsync(args);

if (args.Contains("--solution-daemon", StringComparer.OrdinalIgnoreCase))
    return await SolutionDaemon.RunAsync();

return args.Contains("--daemon", StringComparer.OrdinalIgnoreCase)
    ? await Daemon.RunAsync()
    : await OneShot.RunAsync(args);

internal static class JsonOptions
{
    public static readonly JsonSerializerOptions Value = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        PropertyNameCaseInsensitive = true,
        WriteIndented = false,
    };
}

internal sealed class AnalyzerShadow : IDisposable
{
    private readonly string _root;
    private readonly Dictionary<string, string> _directories = new(StringComparer.OrdinalIgnoreCase);

    public AnalyzerShadow()
    {
        _root = Path.Combine(
            Path.GetTempPath(),
            "RoslynGeneratedExplorer",
            Guid.NewGuid().ToString("N"));
        Loader = new ShadowLoader();
    }

    public IAnalyzerAssemblyLoader Loader { get; }

    public string Copy(string analyzerPath)
    {
        var directory = Path.GetDirectoryName(analyzerPath);
        var fileName = Path.GetFileName(analyzerPath);
        if (string.IsNullOrEmpty(directory) || string.IsNullOrEmpty(fileName))
            return analyzerPath;
        if (!_directories.TryGetValue(directory, out var shadowDirectory))
        {
            shadowDirectory = Path.Combine(_root, Hash(directory));
            try
            {
                Directory.CreateDirectory(shadowDirectory);
                foreach (var source in Directory.EnumerateFiles(directory))
                {
                    var extension = Path.GetExtension(source);
                    if (!extension.Equals(".dll", StringComparison.OrdinalIgnoreCase) &&
                        !extension.Equals(".json", StringComparison.OrdinalIgnoreCase) &&
                        !extension.Equals(".config", StringComparison.OrdinalIgnoreCase))
                        continue;
                    try
                    {
                        File.Copy(
                            source,
                            Path.Combine(shadowDirectory, Path.GetFileName(source)),
                            overwrite: true);
                    }
                    catch
                    {
                        // best effort
                    }
                }
            }
            catch
            {
                return analyzerPath;
            }
            _directories[directory] = shadowDirectory;
        }
        var shadow = Path.Combine(shadowDirectory, fileName);
        return File.Exists(shadow) ? shadow : analyzerPath;
    }

    private static string Hash(string value)
    {
        var bytes = SHA256.HashData(Encoding.UTF8.GetBytes(value));
        return Convert.ToHexString(bytes, 0, 8);
    }

    public void Dispose()
    {
        try
        {
            if (Directory.Exists(_root))
                Directory.Delete(_root, recursive: true);
        }
        catch
        {
            // loaded assemblies keep the shadow directory locked; it lives under temp
        }
    }

    private sealed class ShadowLoader : IAnalyzerAssemblyLoader
    {
        public void AddDependencyLocation(string fullPath)
        {
        }

        public Assembly LoadFromPath(string fullPath)
        {
            var directory = Path.GetDirectoryName(fullPath);
            if (string.IsNullOrEmpty(directory))
                return Assembly.LoadFrom(fullPath);
            var context = new ShadowLoadContext(directory);
            return context.LoadFromAssemblyPath(fullPath);
        }
    }

    private sealed class ShadowLoadContext : AssemblyLoadContext
    {
        private readonly string _directory;

        public ShadowLoadContext(string directory)
            : base(isCollectible: false)
        {
            _directory = directory;
        }

        protected override Assembly? Load(AssemblyName assemblyName)
        {
            var candidate = Path.Combine(_directory, assemblyName.Name + ".dll");
            return File.Exists(candidate) ? LoadFromAssemblyPath(candidate) : null;
        }
    }
}

internal static class AnalyzerShadowing
{
    public static Project CreateShadowProject(AnalyzerShadow shadow, Project project)
    {
        var solution = project.Solution;
        var ids = new HashSet<ProjectId> { project.Id };
        foreach (var id in solution.GetProjectDependencyGraph()
                     .GetProjectsThatThisProjectTransitivelyDependsOn(project.Id))
            ids.Add(id);
        foreach (var id in ids)
        {
            var current = solution.GetProject(id);
            if (current is null)
                continue;
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var references = new List<AnalyzerReference>();
            foreach (var reference in current.AnalyzerReferences)
            {
                if (reference is AnalyzerFileReference fileReference &&
                    File.Exists(fileReference.FullPath))
                {
                    if (!seen.Add(Path.GetFileName(fileReference.FullPath)))
                        continue;
                    var shadowPath = shadow.Copy(fileReference.FullPath);
                    references.Add(new AnalyzerFileReference(shadowPath, shadow.Loader));
                }
                else
                {
                    references.Add(reference);
                }
            }
            solution = solution.WithProjectAnalyzerReferences(id, references);
        }
        return solution.GetProject(project.Id) ?? project;
    }
}

internal sealed class Request
{
    public int Id { get; set; }    public string Type { get; set; } = "";
    public string? Project { get; set; }
    public string? Tfm { get; set; }
    public List<string>? Tfms { get; set; }
    public string? Configuration { get; set; }
    public List<FileChange>? Files { get; set; }
    public bool ApplyOnly { get; set; }
    public string? Solution { get; set; }
    public List<string>? Projects { get; set; }
    public List<TargetRef>? Targets { get; set; }
    public string? Document { get; set; }

    public List<string> RequestedTfms() =>
        Tfms is { Count: > 0 }
            ? Tfms
            : Tfm is { Length: > 0 }
                ? [Tfm]
                : [];
}

internal sealed class FileChange
{
    public string Path { get; set; } = "";
    public string Text { get; set; } = "";
}

internal sealed class SidecarResponse
{
    public int Id { get; set; }
    public bool Ok { get; set; }
    public string? Project { get; set; }
    public string? Tfm { get; set; }
    public string? Reason { get; set; }
    public long ElapsedMs { get; set; }
    public List<string>? Tfms { get; set; }
    public List<string>? Analyzers { get; set; }
    public List<string>? AdditionalFiles { get; set; }
    public List<GeneratedDoc>? Docs { get; set; }
    public List<TfmResult>? Results { get; set; }
    public List<SolutionProjectInfo>? Projects { get; set; }
    public List<ClassifiedSpanInfo>? Spans { get; set; }
    public string? Error { get; set; }
    public bool Reloaded { get; set; }

    public static SidecarResponse Fail(int id, string error) => new() { Id = id, Ok = false, Error = error };
}

internal sealed record GeneratedDoc(
    string GeneratorAssembly,
    string GeneratorType,
    string HintName,
    string FileName,
    string? Path,
    string Content);

internal sealed record TfmResult(
    string Tfm,
    List<string> Analyzers,
    List<GeneratedDoc> Docs,
    long ElapsedMs)
{
    public string? Project { get; init; }
    public List<string> AdditionalFiles { get; init; } = [];
}

internal sealed class TargetRef
{
    public string Project { get; set; } = "";
    public string Tfm { get; set; } = "";
}

internal sealed class SolutionProjectInfo
{
    public string Path { get; set; } = "";
    public string Name { get; set; } = "";
    public List<string> Tfms { get; set; } = [];
}

internal sealed class ClassifiedSpanInfo
{
    public int Start { get; set; }
    public int Length { get; set; }
    public string Type { get; set; } = "";
}

internal sealed class WorkspaceSession : IDisposable
{
    private MSBuildWorkspace? _workspace;
    private AnalyzerShadow? _shadow;
    private readonly Dictionary<string, Project> _byTfm = new(StringComparer.OrdinalIgnoreCase);

    public string? ProjectPath { get; private set; }
    public string? Configuration { get; private set; }
    public List<string> Tfms { get; private set; } = [];

    public async Task<List<string>> OpenAsync(string project, string? configuration)
    {
        var path = Path.GetFullPath(project);
        if (_workspace is not null &&
            ProjectPath is not null &&
            Util.SamePath(ProjectPath, path) &&
            string.Equals(Configuration, configuration, StringComparison.OrdinalIgnoreCase))
        {
            return Tfms;
        }

        Dispose();
        MsBuildSetup.Ensure(path);

        var properties = new Dictionary<string, string>
        {
            [Util.SidecarProperty] = "true",
        };
        if (!string.IsNullOrEmpty(configuration))
            properties["Configuration"] = configuration;

        _workspace = MSBuildWorkspace.Create(properties);
        _workspace.WorkspaceFailed += (_, e) =>
        {
            if (e.Diagnostic.Kind == WorkspaceDiagnosticKind.Failure)
                Logger.Write("[workspace-failure] " + e.Diagnostic.Message);
        };

        var opened = await _workspace.OpenProjectAsync(path);
        ProjectPath = path;
        Configuration = configuration;

        var solution = _workspace.CurrentSolution;
        var matching = solution.Projects
            .Where(p => Util.SamePath(p.FilePath, path))
            .ToList();
        if (matching.Count == 0)
        {
            var expected = Path.GetFileNameWithoutExtension(path);
            matching = solution.Projects
                .Where(p => p.Name.Equals(expected, StringComparison.OrdinalIgnoreCase) ||
                            p.Name.StartsWith(expected + "(", StringComparison.OrdinalIgnoreCase))
                .ToList();
        }
        if (matching.Count == 0)
            matching = [opened];

        var fallbackTfm = Util.ReadTargetFramework(path) ?? "default";
        _byTfm.Clear();
        foreach (var project2 in matching)
        {
            var tfm = Util.TfmOf(project2.Name);
            if (string.IsNullOrEmpty(tfm))
                tfm = fallbackTfm;
            _byTfm[tfm] = project2;
        }

        Tfms = _byTfm.Keys.OrderByDescending(Util.TfmRank).ToList();
        Logger.Write($"opened '{Path.GetFileName(path)}' with {Tfms.Count} TFM(s): {string.Join(", ", Tfms)}");
        return Tfms;
    }

    public async Task<TfmResult> SnapshotTfmAsync(string tfm)
    {
        if (_workspace is null)
            throw new InvalidOperationException("no project open");
        var project = GetProject(tfm);
        var shadowProject = ShadowProject(project);
        var started = Stopwatch.StartNew();
        var analyzers = Util.AnalyzerNames(project);
        var docs = await Util.GeneratedDocsAsync(shadowProject);
        return new TfmResult(tfm, analyzers, docs, started.ElapsedMilliseconds)
        {
            AdditionalFiles = Util.AdditionalFiles(project),
        };
    }

    public async Task<List<TfmResult>> SnapshotTfmsAsync(IEnumerable<string> tfms)
    {
        var results = new List<TfmResult>();
        foreach (var tfm in tfms)
            results.Add(await SnapshotTfmAsync(tfm));
        return results;
    }

    public async Task<List<ClassifiedSpanInfo>> ClassifyAsync(string tfm, string document)
    {
        if (_workspace is null)
            throw new InvalidOperationException("no project open");
        var project = GetProject(tfm);
        return await Util.ClassifyProjectAsync(ShadowProject(project), document);
    }

    public bool TryApplyChanges(IEnumerable<FileChange> files, out bool missing)
    {
        missing = false;
        if (_workspace is null)
            throw new InvalidOperationException("no project open");

        var solution = _workspace.CurrentSolution;
        var changed = false;
        foreach (var change in files)
        {
            var fullPath = Path.GetFullPath(change.Path);
            var ids = solution.GetDocumentIdsWithFilePath(fullPath).ToList();
            if (ids.Count == 0)
            {
                missing = true;
                continue;
            }

            var text = SourceText.From(change.Text, Encoding.UTF8);
            foreach (var id in ids)
            {
                var document = solution.GetDocument(id);
                if (document is null)
                    continue;
                if (document.GetTextAsync().GetAwaiter().GetResult().ContentEquals(text))
                    continue;
                solution = solution.WithDocumentText(id, text);
                changed = true;
            }
        }

        if (missing)
            return false;
        if (!changed)
            return true;
        return _workspace.TryApplyChanges(solution);
    }

    public string ProjectName => ProjectPath is null ? "" : Path.GetFileNameWithoutExtension(ProjectPath);

    private Project ShadowProject(Project project)
    {
        _shadow ??= new AnalyzerShadow();
        return AnalyzerShadowing.CreateShadowProject(_shadow, project);
    }

    public void Dispose()
    {
        _shadow?.Dispose();
        _shadow = null;
        _workspace?.Dispose();
        _workspace = null;
        _byTfm.Clear();
        Tfms = [];
    }

    private Project GetProject(string tfm)
    {
        if (_byTfm.TryGetValue(tfm, out var project))
            return project;
        var bySuffix = _byTfm.FirstOrDefault(pair =>
            pair.Key.Equals(tfm, StringComparison.OrdinalIgnoreCase));
        if (bySuffix.Value is not null)
            return bySuffix.Value;
        throw new InvalidOperationException($"target framework '{tfm}' is not loaded");
    }
}

internal sealed class SolutionSession : IDisposable
{
    private MSBuildWorkspace? _workspace;
    private AnalyzerShadow? _shadow;
    private readonly Dictionary<string, Dictionary<string, Project>> _byPath =
        new(StringComparer.OrdinalIgnoreCase);
    private List<string> _wanted = [];

    public string? SolutionPath { get; private set; }
    public string? Configuration { get; private set; }
    public List<SolutionProjectInfo> Projects { get; private set; } = [];

    public async Task<List<SolutionProjectInfo>> OpenAsync(
        string solutionPath,
        string? configuration,
        List<string>? wantedProjects,
        bool force = false)
    {
        var path = Path.GetFullPath(solutionPath);
        if (!force &&
            _workspace is not null &&
            Util.SamePath(SolutionPath, path) &&
            string.Equals(Configuration, configuration, StringComparison.OrdinalIgnoreCase))
        {
            return Projects;
        }

        Dispose();
        MsBuildSetup.Ensure(path);

        var properties = new Dictionary<string, string>
        {
            [Util.SidecarProperty] = "true",
        };
        if (!string.IsNullOrEmpty(configuration))
            properties["Configuration"] = configuration;

        _workspace = MSBuildWorkspace.Create(properties);
        _workspace.WorkspaceFailed += (_, e) =>
        {
            if (e.Diagnostic.Kind == WorkspaceDiagnosticKind.Failure)
                Logger.Write("[workspace-failure] " + e.Diagnostic.Message);
        };

        var solution = await _workspace.OpenSolutionAsync(path);
        SolutionPath = path;
        Configuration = configuration;
        _wanted = wantedProjects?.Select(Path.GetFullPath).ToList() ?? [];

        var candidates = solution.Projects
            .Where(p => p.FilePath is not null)
            .ToList();
        var targets = _wanted.Count > 0
            ? _wanted
            : candidates
                .Select(p => Path.GetFullPath(p.FilePath!))
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToList();

        var projects = new List<SolutionProjectInfo>();
        foreach (var target in targets)
        {
            var matches = candidates
                .Where(p => Util.SamePath(p.FilePath, target))
                .ToList();
            if (matches.Count == 0)
                continue;

            var fallbackTfm = Util.ReadTargetFramework(target) ?? "default";
            var byTfm = new Dictionary<string, Project>(StringComparer.OrdinalIgnoreCase);
            foreach (var project in matches)
            {
                var tfm = Util.TfmOf(project.Name);
                if (string.IsNullOrEmpty(tfm))
                    tfm = fallbackTfm;
                byTfm[tfm] = project;
            }

            _byPath[target] = byTfm;
            projects.Add(new SolutionProjectInfo
            {
                Path = target,
                Name = Path.GetFileNameWithoutExtension(target),
                Tfms = byTfm.Keys.OrderByDescending(Util.TfmRank).ToList(),
            });
        }

        Projects = projects;
        Logger.Write($"solution opened: {projects.Count} project(s)");
        return Projects;
    }

    public async Task<TfmResult> SnapshotAsync(string projectPath, string tfm)
    {
        if (_workspace is null)
            throw new InvalidOperationException("no solution open");

        var path = Path.GetFullPath(projectPath);
        if (!_byPath.TryGetValue(path, out var byTfm))
        {
            var pair = _byPath.FirstOrDefault(entry => Util.SamePath(entry.Key, path));
            byTfm = pair.Value;
        }
        if (byTfm is null)
            throw new InvalidOperationException($"project '{projectPath}' is not loaded");

        if (!byTfm.TryGetValue(tfm, out var project))
        {
            var pair = byTfm.FirstOrDefault(entry =>
                entry.Key.Equals(tfm, StringComparison.OrdinalIgnoreCase));
            project = pair.Value;
        }
        if (project is null)
            throw new InvalidOperationException($"target framework '{tfm}' is not loaded");

        var shadowProject = EnsureShadowed(project);

        var started = Stopwatch.StartNew();
        var analyzers = Util.AnalyzerNames(project);
        var docs = await Util.GeneratedDocsAsync(shadowProject);
        return new TfmResult(tfm, analyzers, docs, started.ElapsedMilliseconds)
        {
            Project = path,
            AdditionalFiles = Util.AdditionalFiles(project),
        };
    }

    public bool TryApplyChanges(IEnumerable<FileChange> files, out bool missing)
    {
        missing = false;
        if (_workspace is null)
            throw new InvalidOperationException("no solution open");

        var solution = _workspace.CurrentSolution;
        var changed = false;
        foreach (var change in files)
        {
            var fullPath = Path.GetFullPath(change.Path);
            var ids = solution.GetDocumentIdsWithFilePath(fullPath).ToList();
            if (ids.Count == 0)
            {
                missing = true;
                continue;
            }

            var text = SourceText.From(change.Text, Encoding.UTF8);
            foreach (var id in ids)
            {
                var document = solution.GetDocument(id);
                if (document is null)
                    continue;
                if (document.GetTextAsync().GetAwaiter().GetResult().ContentEquals(text))
                    continue;
                solution = solution.WithDocumentText(id, text);
                changed = true;
            }
        }

        if (missing)
            return false;
        if (!changed)
            return true;
        return _workspace.TryApplyChanges(solution);
    }

    public async Task<List<ClassifiedSpanInfo>> ClassifyAsync(
        string projectPath,
        string tfm,
        string document)
    {
        if (_workspace is null)
            throw new InvalidOperationException("no solution open");

        var path = Path.GetFullPath(projectPath);
        if (!_byPath.TryGetValue(path, out var byTfm))
        {
            var pair = _byPath.FirstOrDefault(entry => Util.SamePath(entry.Key, path));
            byTfm = pair.Value;
        }
        if (byTfm is null)
            throw new InvalidOperationException($"project '{projectPath}' is not loaded");

        if (!byTfm.TryGetValue(tfm, out var project))
        {
            var pair = byTfm.FirstOrDefault(entry =>
                entry.Key.Equals(tfm, StringComparison.OrdinalIgnoreCase));
            project = pair.Value;
        }
        if (project is null)
            throw new InvalidOperationException($"target framework '{tfm}' is not loaded");

        return await Util.ClassifyProjectAsync(EnsureShadowed(project), document);
    }

    private Project EnsureShadowed(Project project)
    {
        _shadow ??= new AnalyzerShadow();
        return AnalyzerShadowing.CreateShadowProject(_shadow, project);
    }

    public void Dispose()
    {
        _shadow?.Dispose();
        _shadow = null;
        _workspace?.Dispose();
        _workspace = null;
        _byPath.Clear();
        Projects = [];
    }
}

internal static class SolutionDaemon
{
    public static async Task<int> RunAsync()
    {
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        var state = new State();
        try
        {
            string? line;
            while ((line = await Console.In.ReadLineAsync()) is not null)
            {
                if (string.IsNullOrWhiteSpace(line))
                    continue;

                var response = await state.ProcessAsync(line);
                Console.Out.WriteLine(JsonSerializer.Serialize(response, JsonOptions.Value));
                Console.Out.Flush();

                if (state.ShutdownRequested)
                    break;
            }
        }
        finally
        {
            state.Dispose();
        }
        return 0;
    }

    private sealed class State : IDisposable
    {
        private readonly SolutionSession _session = new();
        private List<string> _wanted = [];

        public bool ShutdownRequested { get; private set; }

        public async Task<SidecarResponse> ProcessAsync(string line)
        {
            Request? request = null;
            try
            {
                request = JsonSerializer.Deserialize<Request>(line, JsonOptions.Value);
                if (request is null)
                    throw new InvalidOperationException("empty request");

                return request.Type.ToLowerInvariant() switch
                {
                    "opensolution" => await OpenSolutionAsync(request),
                    "docs" => await DocsAsync(request),
                    "classify" => await ClassifyAsync(request),
                    "update" => await UpdateAsync(request),
                    "reload" => await ReloadAsync(request),
                    "shutdown" => Shutdown(request),
                    _ => SidecarResponse.Fail(request.Id, $"unknown request type '{request.Type}'"),
                };
            }
            catch (Exception ex)
            {
                Logger.Write(ex.ToString());
                return SidecarResponse.Fail(request?.Id ?? 0, ex.Message);
            }
        }

        private async Task<SidecarResponse> OpenSolutionAsync(Request request)
        {
            if (string.IsNullOrEmpty(request.Solution))
                throw new InvalidOperationException("solution is required");

            var started = Stopwatch.StartNew();
            _wanted = request.Projects?.ToList() ?? [];
            var projects = await _session.OpenAsync(
                request.Solution,
                request.Configuration,
                request.Projects);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "solution-opened",
                Projects = projects,
                ElapsedMs = started.ElapsedMilliseconds,
            };
        }

        private async Task<SidecarResponse> DocsAsync(Request request)
        {
            if (string.IsNullOrEmpty(request.Project) || string.IsNullOrEmpty(request.Tfm))
                throw new InvalidOperationException("project and tfm are required");

            var result = await _session.SnapshotAsync(request.Project, request.Tfm);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "docs",
                Project = result.Project,
                Tfm = result.Tfm,
                Analyzers = result.Analyzers,
                AdditionalFiles = result.AdditionalFiles,
                Docs = result.Docs,
                ElapsedMs = result.ElapsedMs,
            };
        }

        private async Task<SidecarResponse> ClassifyAsync(Request request)
        {
            if (string.IsNullOrEmpty(request.Project) ||
                string.IsNullOrEmpty(request.Tfm) ||
                string.IsNullOrEmpty(request.Document))
                throw new InvalidOperationException("project, tfm and document are required");

            var spans = await _session.ClassifyAsync(request.Project, request.Tfm, request.Document);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "classified",
                Spans = spans,
            };
        }

        private async Task<SidecarResponse> UpdateAsync(Request request)
        {
            var targets = request.Targets ?? [];
            if (!_session.TryApplyChanges(request.Files ?? [], out var missing) || missing)
            {
                Logger.Write("solution changes could not be applied; reopening");
                return await ReopenAsync(request, targets, "reloaded");
            }

            if (request.ApplyOnly)
            {
                return new SidecarResponse
                {
                    Id = request.Id,
                    Ok = true,
                    Reason = "applied",
                    Projects = _session.Projects,
                };
            }

            var results = await SnapshotTargetsAsync(targets);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "updated",
                Projects = _session.Projects,
                Results = results,
            };
        }

        private async Task<SidecarResponse> ReloadAsync(Request request) =>
            await ReopenAsync(request, request.Targets ?? [], "reloaded");

        private async Task<SidecarResponse> ReopenAsync(
            Request request,
            List<TargetRef> targets,
            string reason)
        {
            var solutionPath = _session.SolutionPath ??
                throw new InvalidOperationException("no solution open");
            var configuration = _session.Configuration;
            var projects = await _session.OpenAsync(
                solutionPath,
                configuration,
                _wanted.Count > 0 ? _wanted : null,
                force: true);
            var results = await SnapshotTargetsAsync(targets);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = reason,
                Projects = projects,
                Results = results,
                Reloaded = true,
            };
        }

        private async Task<List<TfmResult>> SnapshotTargetsAsync(List<TargetRef> targets)
        {
            var results = new List<TfmResult>();
            foreach (var target in targets)
            {
                if (string.IsNullOrEmpty(target.Project) || string.IsNullOrEmpty(target.Tfm))
                    continue;
                try
                {
                    results.Add(await _session.SnapshotAsync(target.Project, target.Tfm));
                }
                catch (Exception ex)
                {
                    Logger.Write($"snapshot failed for {target.Project} {target.Tfm}: {ex.Message}");
                }
            }
            return results;
        }

        private SidecarResponse Shutdown(Request request)
        {
            ShutdownRequested = true;
            Dispose();
            return new SidecarResponse { Id = request.Id, Ok = true, Reason = "shutdown", ElapsedMs = 0 };
        }

        public void Dispose() => _session.Dispose();
    }
}

internal static class SolutionProbe
{
    public static async Task<int> RunAsync(string[] args)
    {
        var positional = args.Where(a => !a.StartsWith("--", StringComparison.Ordinal)).ToArray();
        if (positional.Length == 0)
        {
            Console.Error.WriteLine("usage: --solution-probe <solution> [projectFilter] [tfm]");
            return 2;
        }
        var solutionPath = Path.GetFullPath(positional[0]);
        var filter = positional.ElementAtOrDefault(1) ?? "VeloxDev.Core";
        var tfmFilter = positional.ElementAtOrDefault(2) ?? "net8.0";

        MsBuildSetup.Ensure(solutionPath);
        using var workspace = MSBuildWorkspace.Create(new Dictionary<string, string>
        {
            ["Configuration"] = "Debug",
        });
        workspace.WorkspaceFailed += (_, e) =>
        {
            if (e.Diagnostic.Kind == WorkspaceDiagnosticKind.Failure)
                Console.Error.WriteLine("[failure] " + e.Diagnostic.Message);
        };

        var started = Stopwatch.StartNew();
        var solution = await workspace.OpenSolutionAsync(solutionPath);
        Console.WriteLine($"solution opened: {solution.ProjectIds.Count} project(s) in {started.ElapsedMilliseconds}ms");

        var matching = solution.Projects
            .Where(p => p.FilePath is not null && p.FilePath.Contains(filter, StringComparison.OrdinalIgnoreCase))
            .ToList();
        foreach (var project in matching.Take(20))
            Console.WriteLine($"  {project.Name} -> {project.FilePath}");

        var target = matching.FirstOrDefault(p =>
                         p.Name.Contains(tfmFilter, StringComparison.OrdinalIgnoreCase))
                     ?? matching.FirstOrDefault();
        if (target is null)
        {
            Console.WriteLine("no matching project");
            return 1;
        }

        started.Restart();
        var docs = (await target.GetSourceGeneratedDocumentsAsync()).ToList();
        Console.WriteLine($"docs for {target.Name}: {docs.Count} in {started.ElapsedMilliseconds}ms");
        return 0;
    }
}

internal static class Daemon
{
    public static async Task<int> RunAsync()
    {
        Console.InputEncoding = Encoding.UTF8;
        Console.OutputEncoding = Encoding.UTF8;

        var state = new State();
        try
        {
            string? line;
            while ((line = await Console.In.ReadLineAsync()) is not null)
            {
                if (string.IsNullOrWhiteSpace(line))
                    continue;

                var response = await state.ProcessAsync(line);
                Console.Out.WriteLine(JsonSerializer.Serialize(response, JsonOptions.Value));
                Console.Out.Flush();

                if (state.ShutdownRequested)
                    break;
            }
        }
        finally
        {
            state.Dispose();
        }
        return 0;
    }

    private sealed class State : IDisposable
    {
        private readonly WorkspaceSession _session = new();

        public bool ShutdownRequested { get; private set; }

        public async Task<SidecarResponse> ProcessAsync(string line)
        {
            Request? request = null;
            try
            {
                request = JsonSerializer.Deserialize<Request>(line, JsonOptions.Value);
                if (request is null)
                    throw new InvalidOperationException("empty request");

                return request.Type.ToLowerInvariant() switch
                {
                    "open" => await OpenAsync(request),
                    "docs" => await DocsAsync(request),
                    "classify" => await ClassifyAsync(request),
                    "refresh" => await RefreshAsync(request),
                    "update" => await UpdateAsync(request),
                    "reload" => await ReloadAsync(request),
                    "shutdown" => Shutdown(request),
                    _ => SidecarResponse.Fail(request.Id, $"unknown request type '{request.Type}'"),
                };
            }
            catch (Exception ex)
            {
                Logger.Write(ex.ToString());
                return SidecarResponse.Fail(request?.Id ?? 0, ex.Message);
            }
        }

        private async Task<SidecarResponse> OpenAsync(Request request)
        {
            if (string.IsNullOrEmpty(request.Project))
                throw new InvalidOperationException("project is required");

            var started = Stopwatch.StartNew();
            var tfms = await _session.OpenAsync(request.Project, request.Configuration);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "opened",
                Project = _session.ProjectName,
                Tfms = tfms,
                ElapsedMs = started.ElapsedMilliseconds,
            };
        }

        private async Task<SidecarResponse> DocsAsync(Request request)
        {
            if (string.IsNullOrEmpty(request.Tfm))
                throw new InvalidOperationException("tfm is required");
            var result = await _session.SnapshotTfmAsync(request.Tfm);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "docs",
                Project = _session.ProjectName,
                Tfm = result.Tfm,
                Analyzers = result.Analyzers,
                AdditionalFiles = result.AdditionalFiles,
                Docs = result.Docs,
                ElapsedMs = result.ElapsedMs,
            };
        }

        private async Task<SidecarResponse> ClassifyAsync(Request request)
        {
            if (string.IsNullOrEmpty(request.Tfm) || string.IsNullOrEmpty(request.Document))
                throw new InvalidOperationException("tfm and document are required");
            var spans = await _session.ClassifyAsync(request.Tfm, request.Document);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "classified",
                Spans = spans,
            };
        }

        private async Task<SidecarResponse> RefreshAsync(Request request)
        {
            var tfms = request.RequestedTfms();
            if (tfms.Count == 0)
                tfms = _session.Tfms;
            var results = await _session.SnapshotTfmsAsync(tfms);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "refreshed",
                Project = _session.ProjectName,
                Tfms = _session.Tfms,
                Results = results,
            };
        }

        private async Task<SidecarResponse> UpdateAsync(Request request)
        {
            var tfms = request.RequestedTfms();
            if (tfms.Count == 0)
                tfms = _session.Tfms;

            if (!_session.TryApplyChanges(request.Files ?? [], out var missing) || missing)
            {
                Logger.Write("changes could not be applied; reloading");
                return await ReloadAsync(request, "reloaded");
            }

            if (request.ApplyOnly)
            {
                return new SidecarResponse
                {
                    Id = request.Id,
                    Ok = true,
                    Reason = "applied",
                    Project = _session.ProjectName,
                    Tfms = _session.Tfms,
                };
            }

            var results = await _session.SnapshotTfmsAsync(tfms);
            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = "updated",
                Project = _session.ProjectName,
                Tfms = _session.Tfms,
                Results = results,
            };
        }

        private async Task<SidecarResponse> ReloadAsync(Request request) =>
            await ReloadAsync(request, "reloaded");

        private async Task<SidecarResponse> ReloadAsync(Request request, string reason)
        {
            var project = _session.ProjectPath ?? throw new InvalidOperationException("no project open");
            var configuration = _session.Configuration;
            var tfms = request.RequestedTfms();
            _session.Dispose();
            var opened = await _session.OpenAsync(project, configuration);
            var results = tfms.Count > 0
                ? await _session.SnapshotTfmsAsync(tfms.Where(t => opened.Contains(t, StringComparer.OrdinalIgnoreCase)))
                : null;

            return new SidecarResponse
            {
                Id = request.Id,
                Ok = true,
                Reason = reason,
                Project = _session.ProjectName,
                Tfms = opened,
                Results = results,
                Reloaded = true,
            };
        }

        private SidecarResponse Shutdown(Request request)
        {
            ShutdownRequested = true;
            Dispose();
            return new SidecarResponse { Id = request.Id, Ok = true, Reason = "shutdown", ElapsedMs = 0 };
        }

        public void Dispose() => _session.Dispose();
    }
}

internal static class OneShot
{
    public static async Task<int> RunAsync(string[] args)
    {
        var jsonMode = args.Contains("--json", StringComparer.OrdinalIgnoreCase);
        var positional = args.Where(a => !a.StartsWith("--", StringComparison.Ordinal)).ToArray();
        if (positional.Length == 0)
        {
            Console.Error.WriteLine("usage: RoslynGeneratedExplorer.Sidecar <project.csproj> [tfm] [--json] [--daemon]");
            return 2;
        }

        var projectPath = Path.GetFullPath(positional[0]);
        var requestedTfm = positional.ElementAtOrDefault(1);
        var started = Stopwatch.StartNew();

        using var session = new WorkspaceSession();
        var tfms = await session.OpenAsync(projectPath, null);
        var tfm = !string.IsNullOrEmpty(requestedTfm)
            ? tfms.FirstOrDefault(t => t.Equals(requestedTfm, StringComparison.OrdinalIgnoreCase)) ?? requestedTfm
            : tfms.FirstOrDefault();
        if (tfm is null)
            throw new InvalidOperationException("no target framework loaded");
        var result = await session.SnapshotTfmAsync(tfm);

        if (jsonMode)
        {
            var response = new SidecarResponse
            {
                Ok = true,
                Reason = "oneshot",
                Project = session.ProjectName,
                Tfm = result.Tfm,
                Tfms = tfms,
                Analyzers = result.Analyzers,
                AdditionalFiles = result.AdditionalFiles,
                Docs = result.Docs,
                ElapsedMs = started.ElapsedMilliseconds,
            };
            Console.Out.Write(JsonSerializer.Serialize(response, JsonOptions.Value));
            return 0;
        }

        Console.WriteLine($"Opened '{session.ProjectName}', TFMs: {string.Join(", ", tfms)}");
        Console.WriteLine($"--- {tfm}: {result.Docs.Count} generated docs, {result.Analyzers.Count} analyzers ({started.ElapsedMilliseconds} ms)");
        foreach (var doc in result.Docs)
        {
            Console.WriteLine($"--- [{doc.GeneratorAssembly}/{doc.GeneratorType}] hint={doc.HintName} chars={doc.Content.Length}");
            Console.WriteLine(string.Join("\n", doc.Content.Split('\n').Take(5)));
        }
        return 0;
    }
}

internal static class MsBuildSetup
{
    public static void Ensure(string projectPath)
    {
        if (MSBuildLocator.IsRegistered)
            return;

        var directory = Path.GetDirectoryName(projectPath);
        var sdkVersion = string.IsNullOrEmpty(directory) ? null : TryGetSdkVersion(directory);
        var instances = MSBuildLocator.QueryVisualStudioInstances().ToList();
        if (instances.Count == 0)
            throw new InvalidOperationException("no MSBuild instances found");

        VisualStudioInstance? chosen = null;
        if (sdkVersion is not null)
        {
            chosen = instances.FirstOrDefault(i => i.Version.ToString() == sdkVersion);
            if (chosen is null && Version.TryParse(sdkVersion, out var parsed))
            {
                chosen = instances.FirstOrDefault(i =>
                    i.Version.Major == parsed.Major &&
                    i.Version.Minor == parsed.Minor &&
                    i.Version.Build == parsed.Build);
            }
        }
        chosen ??= instances.OrderByDescending(i => i.Version).First();

        MSBuildLocator.RegisterInstance(chosen);
        Logger.Write($"MSBuild: {chosen.Name} {chosen.Version} (project sdk: {sdkVersion ?? "n/a"})");
    }

    private static string? TryGetSdkVersion(string workingDirectory)
    {
        try
        {
            var startInfo = new ProcessStartInfo("dotnet", "--version")
            {
                WorkingDirectory = workingDirectory,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                UseShellExecute = false,
                CreateNoWindow = true,
            };
            using var process = Process.Start(startInfo);
            if (process is null)
                return null;
            var output = process.StandardOutput.ReadToEnd().Trim();
            process.WaitForExit(15000);
            return process.ExitCode == 0 && Version.TryParse(output, out _) ? output : null;
        }
        catch
        {
            return null;
        }
    }
}

internal static class Logger
{
    public static void Write(string message) => Console.Error.WriteLine(message);
}

internal static class Util
{
    // Lets the sidecar's own design-time build skip the extension's generated-source injection.
    public const string SidecarProperty = "RoslynGeneratedExplorerSidecar";

    public static bool SamePath(string? left, string? right)
    {
        if (string.IsNullOrEmpty(left) || string.IsNullOrEmpty(right))
            return false;
        return string.Equals(
            Path.GetFullPath(left),
            Path.GetFullPath(right),
            OperatingSystem.IsWindows() ? StringComparison.OrdinalIgnoreCase : StringComparison.Ordinal);
    }

    public static string TfmOf(string name)
    {
        var start = name.LastIndexOf('(');
        return start >= 0 && name.EndsWith(')') ? name[(start + 1)..^1] : "";
    }

    public static double TfmRank(string tfm)
    {
        if (tfm.StartsWith("netstandard", StringComparison.OrdinalIgnoreCase)) return -1;
        if (tfm.StartsWith("netframework", StringComparison.OrdinalIgnoreCase)) return -2;
        var digits = new string(tfm.SkipWhile(c => !char.IsDigit(c))
            .TakeWhile(c => char.IsDigit(c) || c == '.').ToArray());
        return double.TryParse(digits, System.Globalization.NumberStyles.Float,
            System.Globalization.CultureInfo.InvariantCulture, out var value) ? value : 0;
    }

    public static (string Assembly, string Type) ParseGenerator(string? path)
    {
        if (string.IsNullOrEmpty(path))
            return ("", "");
        var directory = Path.GetDirectoryName(path);
        if (string.IsNullOrEmpty(directory))
            return ("", "");
        return (Path.GetFileName(Path.GetDirectoryName(directory)) ?? "",
                Path.GetFileName(directory));
    }

    public static async Task<List<GeneratedDoc>> GeneratedDocsAsync(Project project)
    {
        var generated = (await project.GetSourceGeneratedDocumentsAsync()).ToList();
        var texts = await Task.WhenAll(generated.Select(document => document.GetTextAsync()));
        var docs = new List<GeneratedDoc>(generated.Count);
        for (var i = 0; i < generated.Count; i++)
        {
            var document = generated[i];
            var (assembly, type) = ParseGenerator(document.FilePath);
            docs.Add(new GeneratedDoc(
                assembly,
                type,
                document.HintName,
                document.Name,
                document.FilePath,
                texts[i].ToString()));
        }
        return docs;
    }

    public static List<string> AnalyzerNames(Project project)
    {
        return project.AnalyzerReferences
            .Select(FriendlyName)
            .Where(name => !string.IsNullOrWhiteSpace(name))
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(name => name, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    public static List<string> AdditionalFiles(Project project)
    {
        return project.AdditionalDocuments
            .Select(document => document.FilePath)
            .Where(path => !string.IsNullOrEmpty(path))
            .Select(path => path!)
            .Distinct(StringComparer.OrdinalIgnoreCase)
            .OrderBy(path => path, StringComparer.OrdinalIgnoreCase)
            .ToList();
    }

    public static async Task<List<ClassifiedSpanInfo>> ClassifyProjectAsync(
        Project project,
        string document)
    {
        var docs = await project.GetSourceGeneratedDocumentsAsync();
        var doc = docs.FirstOrDefault(candidate =>
            string.Equals(candidate.HintName, document, StringComparison.Ordinal) ||
            string.Equals(candidate.FilePath, document, StringComparison.OrdinalIgnoreCase));
        if (doc is null)
            throw new InvalidOperationException($"generated document '{document}' not found");

        var text = await doc.GetTextAsync();
        var spans = await Classifier.GetClassifiedSpansAsync(doc, new TextSpan(0, text.Length));
        return spans
            .Select(span => new ClassifiedSpanInfo
            {
                Start = span.TextSpan.Start,
                Length = span.TextSpan.Length,
                Type = span.ClassificationType,
            })
            .ToList();
    }

    private static string FriendlyName(AnalyzerReference reference)
    {
        var full = reference is AnalyzerFileReference file ? file.FullPath : reference.Display;
        var name = Path.GetFileNameWithoutExtension(full);
        return string.IsNullOrEmpty(name) ? full : name;
    }

    public static string? ReadTargetFramework(string projectPath)
    {
        try
        {
            var document = XDocument.Load(projectPath);
            var single = document.Descendants()
                .FirstOrDefault(e => e.Name.LocalName == "TargetFramework");
            if (single is not null)
                return single.Value.Trim();

            var multiple = document.Descendants()
                .FirstOrDefault(e => e.Name.LocalName == "TargetFrameworks");
            var value = multiple?.Value
                .Split(';', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries)
                .FirstOrDefault();
            return string.IsNullOrWhiteSpace(value) ? null : value;
        }
        catch
        {
            return null;
        }
    }
}
