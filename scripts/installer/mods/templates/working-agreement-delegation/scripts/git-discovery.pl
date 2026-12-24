# Proves that the working directory is outside any git repository by walking the directories as git 2.39.5's discovery
# does, in git's own working directory and environment. It never validates what it finds: any entry git would take for a
# repository, broken or not, is unreadable, so a failed `git rev-parse` is read as "outside" only when no entry exists.
#
#   perl git-discovery.pl
#       Prints exactly one line and exits 0:
#       `absent root`     the walk reached / with nothing found;
#       `absent ceiling`  the next step up is a GIT_CEILING_DIRECTORIES entry;
#       `absent mount`    the next step up is another device and GIT_DISCOVERY_ACROSS_FILESYSTEM is not true;
#       `unreadable <reason>`  anything else: GIT_DIR set, an entry found, an unparsable boolean or a stat error.
#       Any other output, or a non-zero exit, is not an absence.
#
# The walk order follows git(1) 2.39 (`--git-dir`, ENVIRONMENT VARIABLES), gitrepository-layout(5) 2.39, and
# setup.c (`setup_git_directory_gently_1`, `is_git_directory`, `canonicalize_ceiling_entry`) and path.c
# (`longest_ancestor_length`) at v2.39.5. Newer git rejects more `.git` failures; the any-entry rule stays fail-closed there.
# Only perl-base modules are used.
use strict;
use warnings;
use Cwd qw(getcwd realpath);
use POSIX qw(ENOENT);

# answer <line>: prints the one answer line and exits 0.
sub answer {
	my ($line) = @_;
	print STDOUT "$line\n";
	exit 0;
}

# is_present <path>: tells whether an entry of any type is at the path; any lstat error but ENOENT is unreadable.
sub is_present {
	my ($path) = @_;
	return 1 if lstat $path;
	answer("unreadable $path: $!") if $! != ENOENT;
	return 0;
}

# device_of <dir>: the device the directory lives on, as git's stat reads it.
sub device_of {
	my ($dir) = @_;
	my @stat = stat $dir;
	answer("unreadable $dir: $!") unless @stat;
	return $stat[0];
}

# is_across_filesystem: parses GIT_DISCOVERY_ACROSS_FILESYSTEM as git_env_bool does; a value git dies on is unreadable.
sub is_across_filesystem {
	my $value = $ENV{GIT_DISCOVERY_ACROSS_FILESYSTEM};
	return 0 unless defined $value;
	return 0 if $value eq '' || $value =~ /^(?:false|no|off)$/i;
	return 1 if $value =~ /^(?:true|yes|on)$/i;
	# why: git_parse_int reads with strtoimax base 0 and a k/m/g unit; past 15 digits an overflow is possible, which git dies on.
	if ($value =~ /^\s*[+-]?(0[xX][0-9a-fA-F]{1,15}|0[0-7]{0,15}|[1-9][0-9]{0,14})[kKmMgG]?$/) {
		my $digits = $1;
		return ($digits =~ /^0[xX]/ ? hex($digits) : $digits =~ /^0/ ? oct($digits) : $digits) != 0 ? 1 : 0;
	}
	answer("unreadable GIT_DISCOVERY_ACROSS_FILESYSTEM is not a boolean: '$value'");
}

# ceilings: GIT_CEILING_DIRECTORIES as canonicalize_ceiling_entry keeps them: empty and relative entries dropped, the
# absolute ones canonicalized until the first empty entry and kept verbatim after it.
sub ceilings {
	my $value = $ENV{GIT_CEILING_DIRECTORIES};
	return () unless defined $value;
	my ($is_after_empty, @kept) = (0);
	for my $entry (split /:/, $value, -1) {
		if ($entry eq '') { $is_after_empty = 1; next }
		next unless $entry =~ m{^/};
		if ($is_after_empty) { push @kept, $entry; next }
		my $real = realpath($entry);
		if (defined $real) { push @kept, $real; next }
		# why: git drops an entry it cannot canonicalize; a missing one cannot be an ancestor of the cwd, any other error is unreadable.
		answer("unreadable ceiling $entry: $!") if $! != ENOENT;
	}
	return @kept;
}

# ceiling_offset <dir> <ceiling>...: the length of the longest ceiling that is a proper ancestor of the dir, as
# longest_ancestor_length answers it; -1 when none is.
sub ceiling_offset {
	my ($dir, @ceilings) = @_;
	return -1 if $dir eq '/';
	my $longest = -1;
	for my $ceiling (@ceilings) {
		my $length = $ceiling eq '/' ? 0 : length $ceiling;
		next unless $length == 0 || (substr($dir, 0, $length) eq $ceiling && substr($dir, $length, 1) eq '/');
		$longest = $length if $length > $longest;
	}
	return $longest;
}

# find_entry <dir>: names what git would take for a repository in the dir, or returns undef.
sub find_entry {
	my ($dir) = @_;
	my $base = $dir eq '/' ? '' : $dir;
	return "$base/.git" if is_present("$base/.git");
	return undef unless is_present("$base/HEAD");
	# why: is_git_directory takes the common directory from GIT_COMMON_DIR or `commondir`, and the objects from GIT_OBJECT_DIRECTORY, before it looks for objects and refs.
	return "$base/HEAD with GIT_COMMON_DIR set" if defined $ENV{GIT_COMMON_DIR};
	for my $name (qw(objects refs commondir)) {
		return "$base/HEAD and $base/$name" if is_present("$base/$name");
	}
	return undef;
}

answer('unreadable GIT_DIR is set') if defined $ENV{GIT_DIR};
my $is_across = is_across_filesystem();
my @ceilings = ceilings();
my $dir = getcwd();
answer("unreadable getcwd: $!") unless defined $dir;
my $ceiling = ceiling_offset($dir, @ceilings);
my $device = $is_across ? undef : device_of($dir);
for (;;) {
	my $entry = find_entry($dir);
	answer("unreadable $entry") if defined $entry;
	answer('absent root') if $dir eq '/';
	my $offset = rindex $dir, '/';
	answer('absent ceiling') if $offset <= $ceiling;
	$dir = $offset > 0 ? substr($dir, 0, $offset) : '/';
	answer('absent mount') if defined $device && device_of($dir) != $device;
}
